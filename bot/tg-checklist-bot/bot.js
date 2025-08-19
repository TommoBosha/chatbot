import 'dotenv/config';
import mongoose from 'mongoose';
import { Telegraf, Markup } from 'telegraf';
import PDFDocument from 'pdfkit';
import fs from 'node:fs';
import path from 'node:path';

/** =========================
 *  0) БАЗА ДАНИХ
 *  ========================= */
await mongoose.connect(process.env.MONGO_URI, { autoIndex: true });
console.log('MongoDB connected');

const bot = new Telegraf(process.env.BOT_TOKEN, { handlerTimeout: 90_000 });

/** =========================
 *  1) СХЕМИ/МОДЕЛІ
 *  ========================= */
const ItemSchema = new mongoose.Schema({
    text: { type: String, required: true },
    done: { type: Boolean, default: false },
    createdBy: { id: Number, username: String },
    createdAt: { type: Date, default: Date.now },
    doneAt: { type: Date }
}, { _id: false });

const ChecklistSchema = new mongoose.Schema({
    chatId: { type: Number, index: true },
    threadId: { type: Number, index: true, default: null },
    name: { type: String, default: 'Checklist' },
    items: { type: [ItemSchema], default: [] },
    isClosed: { type: Boolean, default: false },
    messageId: { type: Number, default: null },
    createdBy: { id: Number, username: String }
}, { timestamps: true });

const Checklist = mongoose.model('Checklist', ChecklistSchema);

/** =========================
 *  2) ХЕЛПЕРИ / РЕНДЕР
 *  ========================= */
function chatKey(ctx) {
    const chatId = ctx.chat?.id;
    const threadId = ctx.message?.message_thread_id
        ?? ctx.callbackQuery?.message?.message_thread_id
        ?? null;
    return { chatId, threadId };
}

async function getActiveList(ctx) {
    const { chatId, threadId } = chatKey(ctx);
    let list = await Checklist.findOne({ chatId, threadId, isClosed: false }).exec();
    if (!list) {
        list = await Checklist.create({
            chatId, threadId, name: 'Checklist', items: [],
            createdBy: { id: ctx.from?.id, username: ctx.from?.username ?? null }
        });
    }
    return list;
}

function escapeHtml(s = '') {
    return s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function renderListHtml(list) {
    if (!list.items.length) {
        return `🧾 <b>${escapeHtml(list.name)}</b>\n(поки що порожньо)\n\nДодайте пункт: <code>/add Купити каву</code>`;
    }
    const lines = list.items.map((it, i) => {
        const mark = it.done ? '✅' : '☐';
        return `${mark} ${i + 1}. ${escapeHtml(it.text)}`;
    });
    return `🧾 <b>${escapeHtml(list.name)}</b>\n` + lines.join('\n');
}

function buildKeyboard(list) {
    const rows = list.items.map((it, i) => ([
        Markup.button.callback((it.done ? '✅' : '☐') + ` ${i + 1}`, `tg:${list._id.toString()}:${i}`)
    ]));
    const controls = [
        Markup.button.callback('🧹 Clear done', `clr:${list._id.toString()}`),
        Markup.button.callback('📤 Export PDF', `exp:${list._id.toString()}`)
    ];
    if (!list.isClosed) rows.push(controls);
    else rows.push([Markup.button.callback('ℹ️ Closed', `noop`)]);
    return Markup.inlineKeyboard(rows);
}

async function syncMessage(ctx, list) {
    const text = renderListHtml(list);
    const keyboard = buildKeyboard(list);
    const { chatId, threadId } = chatKey(ctx);

    try {
        if (list.messageId) {
            await ctx.telegram.editMessageText(
                chatId,
                list.messageId,
                undefined,
                text,
                { ...keyboard, parse_mode: 'HTML' }
            );
            return;
        }
    } catch { }

    const sent = await ctx.telegram.sendMessage(chatId, text, {
        ...keyboard,
        parse_mode: 'HTML',
        message_thread_id: threadId ?? undefined
    });
    list.messageId = sent.message_id;
    await list.save();
}

/** =========================
 *  3) ПАРСЕРИ / ПРЕСЕТИ
 *  ========================= */
function parseQuicklistPayload(raw) {
    const cleaned = (raw ?? '').trim();
    if (!cleaned) return { name: 'Checklist', tasks: [] };

    let name = 'Checklist';
    let tasksStr = cleaned;

    const sepIdx = cleaned.indexOf('|');
    if (sepIdx !== -1) {
        name = cleaned.slice(0, sepIdx).trim() || 'Checklist';
        tasksStr = cleaned.slice(sepIdx + 1);
    }

    const tasks = tasksStr
        .split(/[\n;,]+/g)
        .map(s => s.trim())
        .filter(Boolean);

    return { name, tasks };
}

const PRESETS = {
    sprint: {
        name: 'Sprint TODO',
        items: [
            'Сформувати backlog',
            'Пріоритезувати задачі',
            'Оцінити story points',
            'Підготувати борд (ToDo/InProgress/Review/Done)',
            'Роздати відповідальних'
        ]
    },
    daily: {
        name: 'Daily Standup',
        items: [
            'Що зроблено вчора?',
            'Що робимо сьогодні?',
            'Блокери?',
            'Синхронізація з суміжними задачами'
        ]
    },
    retro: {
        name: 'Retro',
        items: [
            'Що працювало добре',
            'Що було погано',
            'Ідеї покращень',
            'Action items (відповідальні/дедлайни)'
        ]
    },
    onboarding: {
        name: 'Onboarding',
        items: [
            'Доступи (Git, CI/CD, трекер, дизайн)',
            'Огляд архітектури',
            'Запуск локального середовища',
            'Перший PR'
        ]
    }
};

/** =========================
 *  4) PDF ЕКСПОРТ
 *  ========================= */
// шлях до шрифту з кирилицею
const DEFAULT_FONT_PATH = process.env.PDF_FONT
    ? path.resolve(process.cwd(), process.env.PDF_FONT)
    : path.resolve(process.cwd(), 'fonts', 'DejaVuSans.ttf');

function ensureFont(doc) {
    try {
        if (fs.existsSync(DEFAULT_FONT_PATH)) {
            doc.registerFont('ui', DEFAULT_FONT_PATH);
            doc.font('ui');
        } else {
            console.warn('[pdf] Font not found:', DEFAULT_FONT_PATH, '→ fallback to Helvetica (може зламати кирилицю)');
            doc.font('Helvetica'); // може не підтримувати кирилицю
        }
    } catch (e) {
        console.warn('[pdf] Font load error:', e);
        doc.font('Helvetica');
    }
}

function docToBuffer(doc) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        doc.on('data', c => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
    });
}

async function generateChecklistPdf(list) {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    ensureFont(doc);

    // Заголовок
    doc.fontSize(18).text(`Checklist: ${list.name}`, { align: 'left' });
    doc.moveDown(0.5);
    const doneCount = list.items.filter(i => i.done).length;
    doc.fontSize(11).fillColor('#555')
        .text(`Усього пунктів: ${list.items.length}  •  Виконано: ${doneCount}`, { align: 'left' });
    doc.moveDown();

    // Лінія
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#cccccc').stroke();
    doc.moveDown();

    // Список
    doc.fillColor('black').fontSize(12);
    list.items.forEach((it, i) => {
        const mark = it.done ? '[x]' : '[ ]';
        doc.text(`${mark} ${i + 1}. ${it.text}`, { lineGap: 2 });
    });

    // Футер
    doc.moveDown();
    doc.fontSize(10).fillColor('#777')
        .text(`Згенеровано: ${new Date().toLocaleString()}`, { align: 'right' });

    doc.end();
    return await docToBuffer(doc);
}

/** =========================
 *  5) КОМАНДИ (меню)
 *  ========================= */
async function registerBotCommands() {
    const base = [
        { command: 'newlist', description: 'Створити новий чек-лист' },
        { command: 'add', description: 'Додати пункт до списку' },
        { command: 'list', description: 'Показати активний список' },
        { command: 'done', description: 'Позначити пункт виконаним: /done 2' },
        { command: 'undone', description: 'Зняти виконання: /undone 2' },
        { command: 'clear_done', description: 'Прибрати виконані пункти' },
        { command: 'close', description: 'Закрити поточний список' },
        { command: 'quicklist', description: 'Новий список + пункти одним викликом' },
        { command: 'preset', description: 'Типові списки: /preset sprint|daily|retro|onboarding' },
        { command: 'help', description: 'Довідка по командах' }
    ];

    await bot.telegram.setMyCommands(base, {
        scope: { type: 'all_private_chats' },
        language_code: 'uk'
    });
    await bot.telegram.setMyCommands(base, {
        scope: { type: 'all_group_chats' },
        language_code: 'uk'
    });
    console.log('Commands registered');
}

const ADMIN_IDS = (process.env.ADMIN_IDS || '')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n));

bot.command('commands_init', async (ctx) => {
    if (ADMIN_IDS.length && !ADMIN_IDS.includes(ctx.from.id)) {
        return ctx.reply('Недостатньо прав.');
    }
    await registerBotCommands();
    await ctx.reply('Команди оновлено.');
});

/** =========================
 *  6) ХЕНДЛЕРИ КОМАНД
 *  ========================= */
bot.start(async (ctx) => {
    await registerBotCommands().catch(() => { });
    await ctx.reply(
        `Привіт! Я бот для чек-листів у групах.

Команди (коротко):
• /newlist [назва]
• /add Текст
• /list
• /done N / /undone N
• /clear_done / /close
• /quicklist Назва | пункт1; пункт2; пункт3
• /preset sprint|daily|retro|onboarding

Порада для груп: вимкніть privacy mode у @BotFather та дайте мені право "Can edit messages".`,
        { parse_mode: 'HTML' }
    );
});

bot.command('help', (ctx) => ctx.reply(
    `Команди:
- /newlist [назва] — створити новий список
- /add Текст — додати пункт
- /list — показати активний список
- /done N — позначити виконаним
- /undone N — зняти виконання
- /clear_done — прибрати виконані пункти
- /close — закрити список (тільки читання)
- /quicklist Назва | a; b; c — створити список і пункти за один раз
- /preset sprint|daily|retro|onboarding — типовий набір пунктів`,
    { parse_mode: 'HTML' }
));

// newlist
bot.command('newlist', async (ctx) => {
    const { chatId, threadId } = chatKey(ctx);
    const name = (ctx.message.text.split(' ').slice(1).join(' ') || 'Checklist').trim();

    await Checklist.updateMany({ chatId, threadId, isClosed: false }, { isClosed: true }).exec();

    const list = await Checklist.create({
        chatId, threadId, name, items: [],
        createdBy: { id: ctx.from.id, username: ctx.from.username ?? null }
    });

    await ctx.reply(`Створено новий список: <b>${escapeHtml(name)}</b>`, {
        parse_mode: 'HTML',
        message_thread_id: threadId ?? undefined
    });
    await syncMessage(ctx, list);
});

// add
bot.command('add', async (ctx) => {
    const text = ctx.message.text.replace(/^\/add(@\S+)?\s*/i, '').trim();
    if (!text) {
        return ctx.reply('Додайте текст пункту: <code>/add Купити каву</code>', { parse_mode: 'HTML' });
    }
    const list = await getActiveList(ctx);
    if (list.isClosed) return ctx.reply('Цей список закрито. Створіть новий через /newlist');

    list.items.push({ text, done: false, createdBy: { id: ctx.from.id, username: ctx.from.username ?? null } });
    await list.save();
    await syncMessage(ctx, list);
});

// list
bot.command('list', async (ctx) => {
    const list = await getActiveList(ctx);
    await syncMessage(ctx, list);
});

// done
bot.command('done', async (ctx) => {
    const idx = parseInt(ctx.message.text.split(/\s+/)[1], 10) - 1;
    const list = await getActiveList(ctx);
    if (Number.isNaN(idx) || idx < 0 || idx >= list.items.length) {
        return ctx.reply('Вкажіть коректний номер: <code>/done 2</code>', { parse_mode: 'HTML' });
    }
    list.items[idx].done = true;
    list.items[idx].doneAt = new Date();
    await list.save();
    await syncMessage(ctx, list);
});

// undone
bot.command('undone', async (ctx) => {
    const idx = parseInt(ctx.message.text.split(/\s+/)[1], 10) - 1;
    const list = await getActiveList(ctx);
    if (Number.isNaN(idx) || idx < 0 || idx >= list.items.length) {
        return ctx.reply('Вкажіть коректний номер: <code>/undone 2</code>', { parse_mode: 'HTML' });
    }
    list.items[idx].done = false;
    list.items[idx].doneAt = null;
    await list.save();
    await syncMessage(ctx, list);
});

// clear_done
bot.command('clear_done', async (ctx) => {
    const list = await getActiveList(ctx);
    const before = list.items.length;
    list.items = list.items.filter(i => !i.done);
    const removed = before - list.items.length;
    await list.save();
    await ctx.reply(`Прибрано виконаних пунктів: ${removed}`);
    await syncMessage(ctx, list);
});

// close
bot.command('close', async (ctx) => {
    const list = await getActiveList(ctx);
    if (list.isClosed) return ctx.reply('Список уже закрито.');
    list.isClosed = true;
    await list.save();
    await ctx.reply('Список закрито. Використайте /newlist для нового.');
    await syncMessage(ctx, list);
});

// quicklist
bot.command('quicklist', async (ctx) => {
    const payload = ctx.message.text.replace(/^\/quicklist(@\S+)?\s*/i, '');
    const { name, tasks } = parseQuicklistPayload(payload);

    const { chatId, threadId } = chatKey(ctx);
    await Checklist.updateMany({ chatId, threadId, isClosed: false }, { isClosed: true }).exec();

    const list = await Checklist.create({
        chatId, threadId, name,
        items: tasks.map(t => ({
            text: t,
            done: false,
            createdBy: { id: ctx.from.id, username: ctx.from.username ?? null }
        })),
        createdBy: { id: ctx.from.id, username: ctx.from.username ?? null }
    });

    await ctx.reply(
        `Створено: <b>${escapeHtml(name)}</b> (${tasks.length} пунктів)`,
        { parse_mode: 'HTML', message_thread_id: threadId ?? undefined }
    );
    await syncMessage(ctx, list);
});

// preset
bot.command('preset', async (ctx) => {
    const key = (ctx.message.text.split(/\s+/)[1] || '').toLowerCase();
    const preset = PRESETS[key];
    if (!preset) {
        return ctx.reply(
            'Доступні пресети: <code>sprint</code>, <code>daily</code>, <code>retro</code>, <code>onboarding</code>.\nПриклад: <code>/preset sprint</code>',
            { parse_mode: 'HTML' }
        );
    }

    const { chatId, threadId } = chatKey(ctx);
    await Checklist.updateMany({ chatId, threadId, isClosed: false }, { isClosed: true }).exec();

    const list = await Checklist.create({
        chatId, threadId, name: preset.name,
        items: preset.items.map(t => ({
            text: t,
            done: false,
            createdBy: { id: ctx.from.id, username: ctx.from.username ?? null }
        })),
        createdBy: { id: ctx.from.id, username: ctx.from.username ?? null }
    });

    await ctx.reply(
        `Створено пресет: <b>${escapeHtml(preset.name)}</b>`,
        { parse_mode: 'HTML', message_thread_id: threadId ?? undefined }
    );
    await syncMessage(ctx, list);
});

/** =========================
 *  7) CALLBACK-КНОПКИ
 *  ========================= */
bot.on('callback_query', async (ctx) => {
    try {
        const data = ctx.callbackQuery.data || '';
        if (data === 'noop') return ctx.answerCbQuery('ℹ️');

        if (data.startsWith('tg:')) {
            const [, id, idxStr] = data.split(':');
            const list = await Checklist.findById(id).exec();
            if (!list || list.isClosed) { await ctx.answerCbQuery('Список недоступний/закритий'); return; }

            const idx = parseInt(idxStr, 10);
            if (Number.isNaN(idx) || idx < 0 || idx >= list.items.length) {
                await ctx.answerCbQuery('Невірний пункт'); return;
            }

            const now = !list.items[idx].done;
            list.items[idx].done = now;
            list.items[idx].doneAt = now ? new Date() : null;
            await list.save();
            await ctx.answerCbQuery(now ? '✅ Виконано' : '↩️ Повернуто');

            const text = renderListHtml(list);
            await ctx.editMessageText(text, { ...buildKeyboard(list), parse_mode: 'HTML' });
            return;
        }

        if (data.startsWith('clr:')) {
            const [, id] = data.split(':');
            const list = await Checklist.findById(id).exec();
            if (!list || list.isClosed) return ctx.answerCbQuery('Список недоступний/закритий');

            const before = list.items.length;
            list.items = list.items.filter(i => !i.done);
            const removed = before - list.items.length;
            await list.save();
            await ctx.answerCbQuery(`Прибрано: ${removed}`);

            const text = renderListHtml(list);
            await ctx.editMessageText(text, { ...buildKeyboard(list), parse_mode: 'HTML' });
            return;
        }

        if (data.startsWith('exp:')) {
            const [, id] = data.split(':');
            const list = await Checklist.findById(id).exec();
            if (!list) return ctx.answerCbQuery('Немає даних');

            await ctx.answerCbQuery('Генерую PDF…');
            const pdf = await generateChecklistPdf(list);
            const filename = `checklist_${list._id.toString().slice(-6)}.pdf`;

            await ctx.replyWithDocument({
                source: pdf,
                filename,
                contentType: 'application/pdf'
            });
            return;
        }

        await ctx.answerCbQuery('∅');
    } catch (e) {
        console.error(e);
        try { await ctx.answerCbQuery('Помилка'); } catch { }
    }
});

/** =========================
 *  8) ЗАПУСК
 *  ========================= */
bot.launch({ dropPendingUpdates: true }).then(() => {
    console.log('Bot started (long polling)');
    registerBotCommands().catch(() => { });
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));


