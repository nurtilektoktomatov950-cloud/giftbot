// GiftBot — бот-розыгрыш подарков в чатах. Cloudflare Worker + D1.
// Отвечает только создателям (ID ниже). Всё настраивается кнопками в личке: /settings.
const OWNERS = ['5611440354', '5885442628'];

const DEF = {
  on: true, cap: 5, per: 'day', minLen: 5, cool: 30, creator: '',
  tpl: '🎉 <b>{winner}</b>, поздравляю! Тебе выпал приз — {prize} ({stars} ⭐) от {creator}!\n\n🎁 Ожидай подарок, он скоро придёт.',
  prizes: [{ id: 1, name: '🧸 Мишка', stars: 15, chance: 0.1, on: true }], nid: 2,
};
const LN = '━━━━━━━━━━━━━━';

async function tg(env, method, body) {
  try {
    const r = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
    });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e) }; }
}
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const nameOf = (u) => ((u.first_name || '') + (u.last_name ? ' ' + u.last_name : '')).trim() || (u.username ? '@' + u.username : 'id' + u.id);
const mention = (id, name) => '<a href="tg://user?id=' + id + '">' + esc(name) + '</a>';
const owners = (env) => OWNERS.concat(String(env.OWNER_IDS || '').split(',').map((x) => x.trim()).filter(Boolean));
const isOwner = (env, id) => owners(env).includes(String(id));
const dayKey = () => Math.floor((Date.now() / 1000 + 21600) / 86400);
const pct = (n) => (Number(n).toFixed(4).replace(/\.?0+$/, '') || '0') + '%';
const oneIn = (c) => (c > 0 ? 'примерно 1 из ' + Math.round(100 / c) + ' сообщений' : 'не выпадает');
function rnd100() { const a = new Uint32Array(1); crypto.getRandomValues(a); return (a[0] / 4294967296) * 100; }

// ---------- база ----------
let schemaDone = false;
async function ensureSchema(env) {
  if (schemaDone) return;
  for (const s of [
    'CREATE TABLE IF NOT EXISTS g_cfg (k TEXT PRIMARY KEY, v TEXT)',
    'CREATE TABLE IF NOT EXISTS g_chats (chat_id INTEGER PRIMARY KEY, title TEXT, en INTEGER DEFAULT 0, ts INTEGER)',
    'CREATE TABLE IF NOT EXISTS g_wins (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER, title TEXT, user_id INTEGER, name TEXT, uname TEXT, prize TEXT, stars INTEGER, mid INTEGER, ts INTEGER, day INTEGER, status TEXT DEFAULT \'pending\')',
    'CREATE TABLE IF NOT EXISTS g_state (uid INTEGER PRIMARY KEY, st TEXT)',
  ]) await env.DB.prepare(s).run();
  schemaDone = true;
}
let cfgCache = null;
async function getCfg(env) {
  if (cfgCache && Date.now() - cfgCache.t < 20000) return cfgCache.v;
  const r = await env.DB.prepare("SELECT v FROM g_cfg WHERE k='cfg'").first();
  let v = {}; try { v = r ? JSON.parse(r.v) : {}; } catch (e) { v = {}; }
  v = Object.assign({}, JSON.parse(JSON.stringify(DEF)), v);
  cfgCache = { t: Date.now(), v }; return v;
}
async function saveCfg(env, v) {
  await env.DB.prepare("INSERT OR REPLACE INTO g_cfg (k,v) VALUES ('cfg',?)").bind(JSON.stringify(v)).run();
  cfgCache = { t: Date.now(), v };
}
const chatCache = new Map();
async function chatEnabled(env, chat, from) {
  const c = chatCache.get(chat.id);
  if (c && Date.now() - c.t < 60000) return c.en;
  let r = await env.DB.prepare('SELECT en FROM g_chats WHERE chat_id=?').bind(chat.id).first();
  if (!r && from && isOwner(env, from.id)) {
    await env.DB.prepare('INSERT OR IGNORE INTO g_chats (chat_id,title,en,ts) VALUES (?,?,1,?)').bind(chat.id, chat.title || '', Math.floor(Date.now() / 1000)).run();
    await notifyOwners(env, '✅ Чат «' + esc(chat.title || chat.id) + '» включён: в нём написал создатель.');
    r = { en: 1 };
  }
  if (!r) {
    await env.DB.prepare('INSERT OR IGNORE INTO g_chats (chat_id,title,en,ts) VALUES (?,?,0,?)').bind(chat.id, chat.title || '', Math.floor(Date.now() / 1000)).run();
    await notifyOwners(env, '➕ Бот оказался в чате «' + esc(chat.title || chat.id) + '». Он <b>выключен</b>, пока ты не разрешишь.', { inline_keyboard: [[{ text: '✅ Включить', callback_data: 's:cht:' + chat.id }, { text: '🚪 Выйти', callback_data: 's:chl:' + chat.id }]] });
    r = { en: 0 };
  }
  chatCache.set(chat.id, { t: Date.now(), en: r.en });
  return r.en;
}
async function notifyOwners(env, text, kb) {
  for (const o of owners(env)) await tg(env, 'sendMessage', { chat_id: Number(o), text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(kb ? { reply_markup: kb } : {}) });
}

// ---------- группы ----------
const lastTry = new Map();
async function onGroup(env, msg) {
  if (!msg.from || msg.from.is_bot || msg.sender_chat || msg.forward_origin || msg.via_bot) return;
  const text = msg.text || msg.caption || '';
  if (isOwner(env, msg.from.id)) { const m = /^\/(on|off|status)(@\w+)?\s*$/i.exec(text.trim()); if (m) return groupCmd(env, msg, m[1].toLowerCase()); }
  const cfg = await getCfg(env);
  if (!cfg.on) return;
  if (text.length < cfg.minLen || text[0] === '/') return;
  const prizes = cfg.prizes.filter((p) => p.on && p.chance > 0);
  if (!prizes.length) return;
  if (!(await chatEnabled(env, msg.chat, msg.from))) return;
  const key = msg.chat.id + ':' + msg.from.id, now = Date.now();
  if (now - (lastTry.get(key) || 0) < cfg.cool * 1000) return;
  if (lastTry.size > 5000) lastTry.clear();
  lastTry.set(key, now);
  let r = rnd100(), win = null;
  for (const p of prizes) { if (r < p.chance) { win = p; break; } r -= p.chance; }
  if (!win) return;
  await giveWin(env, msg, win, cfg);
}
async function groupCmd(env, msg, cmd) {
  const chat = msg.chat, say = (t) => tg(env, 'sendMessage', { chat_id: chat.id, text: t, parse_mode: 'HTML', reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } });
  if (cmd === 'on' || cmd === 'off') {
    await env.DB.prepare('INSERT INTO g_chats (chat_id,title,en,ts) VALUES (?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET en=excluded.en, title=excluded.title').bind(chat.id, chat.title || '', cmd === 'on' ? 1 : 0, Math.floor(Date.now() / 1000)).run();
    chatCache.delete(chat.id);
    return say(cmd === 'on' ? '✅ В этом чате розыгрыш <b>включён</b>.' : '⏸ В этом чате розыгрыш <b>выключен</b>.');
  }
  const cfg = await getCfg(env), me = await tg(env, 'getMe'), r = await env.DB.prepare('SELECT en FROM g_chats WHERE chat_id=?').bind(chat.id).first();
  const seeAll = me.ok && me.result.can_read_all_group_messages;
  const today = (await env.DB.prepare("SELECT COUNT(*) AS n FROM g_wins WHERE day=? AND status!='cancel'").bind(dayKey()).first()).n;
  const tot = cfg.prizes.filter((p) => p.on).reduce((a, p) => a + p.chance, 0);
  return say('📍 <b>Статус чата</b>\n' + LN + '\nЧат: ' + (r && r.en ? '✅ включён' : '❌ выключен (команда /on)') + '\nБот в целом: ' + (cfg.on ? '🟢 включён' : '🔴 выключен (в /settings)') + '\nБот видит все сообщения: ' + (seeAll ? '✅ да' : '❌ <b>нет</b> — в @BotFather: /setprivacy → Disable, потом удали бота из чата и добавь снова') + '\nОбщий шанс: ' + pct(tot) + ' · от ' + cfg.minLen + ' символов · пауза ' + cfg.cool + ' с\nЛимит: ' + limitText(cfg) + '\nПобед сегодня: ' + today);
}
async function giveWin(env, msg, p, cfg) {
  const day = dayKey(), u = msg.from;
  if (cfg.cap > 0) {
    const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM g_wins WHERE day=? AND status!='cancel'").bind(day).first();
    if (c.n >= cfg.cap) return;
  }
  if (cfg.per === 'day') { if (await env.DB.prepare("SELECT 1 AS x FROM g_wins WHERE user_id=? AND day=? AND status!='cancel'").bind(u.id, day).first()) return; }
  if (cfg.per === 'once') { if (await env.DB.prepare("SELECT 1 AS x FROM g_wins WHERE user_id=? AND status!='cancel'").bind(u.id).first()) return; }
  const row = await env.DB.prepare('INSERT INTO g_wins (chat_id,title,user_id,name,uname,prize,stars,mid,ts,day) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id')
    .bind(msg.chat.id, msg.chat.title || '', u.id, nameOf(u), u.username || '', p.name, p.stars, msg.message_id, Math.floor(Date.now() / 1000), day).first();
  const text = cfg.tpl.replace(/\{winner\}/g, esc(nameOf(u))).replace(/\{prize\}/g, esc(p.name)).replace(/\{stars\}/g, String(p.stars)).replace(/\{creator\}/g, esc(cfg.creator || 'создателя'));
  await tg(env, 'sendMessage', { chat_id: msg.chat.id, text, parse_mode: 'HTML', reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, link_preview_options: { is_disabled: true } });
  const url = msg.chat.username ? 'https://t.me/' + msg.chat.username + '/' + msg.message_id : (String(msg.chat.id).startsWith('-100') ? 'https://t.me/c/' + String(msg.chat.id).slice(4) + '/' + msg.message_id : '');
  await notifyOwners(env, '🎁 <b>Новый победитель #' + row.id + '</b>\n' + LN + '\n💬 Чат: ' + esc(msg.chat.title || msg.chat.id) + '\n👤 ' + mention(u.id, nameOf(u)) + (u.username ? ' (@' + esc(u.username) + ')' : '') + '\n🎁 Приз: <b>' + esc(p.name) + '</b> (' + p.stars + ' ⭐)' + (url ? '\n🔗 <a href="' + url + '">Открыть сообщение</a>' : ''),
    { inline_keyboard: [[{ text: '✅ Подарок отправлен', callback_data: 'w:ok:' + row.id }, { text: '❌ Отменить', callback_data: 'w:no:' + row.id }]] });
}
async function markWin(env, id, status) {
  const w = await env.DB.prepare("UPDATE g_wins SET status=? WHERE id=? AND status='pending' RETURNING *").bind(status, id).first();
  if (!w) return null;
  if (status === 'sent') await tg(env, 'sendMessage', { chat_id: w.chat_id, text: '🎁 Подарок для ' + mention(w.user_id, w.name) + ' отправлен! Проверь входящие подарки. Приятного 🥳', parse_mode: 'HTML', reply_parameters: { message_id: w.mid, allow_sending_without_reply: true } });
  return w;
}

// ---------- добавление в чаты ----------
async function onMyChatMember(env, u) {
  const c = u.chat; if (c.type !== 'group' && c.type !== 'supergroup') return;
  const st = u.new_chat_member && u.new_chat_member.status;
  if (st === 'left' || st === 'kicked') { await env.DB.prepare('UPDATE g_chats SET en=0 WHERE chat_id=?').bind(c.id).run(); chatCache.delete(c.id); return; }
  if (st !== 'member' && st !== 'administrator') return;
  if (!isOwner(env, u.from.id)) {
    await tg(env, 'leaveChat', { chat_id: c.id });
    await notifyOwners(env, '🚫 ' + esc(nameOf(u.from)) + (u.from.username ? ' (@' + esc(u.from.username) + ')' : '') + ' добавил(а) бота в чат «' + esc(c.title || c.id) + '». Бот сам вышел.');
    return;
  }
  await env.DB.prepare('INSERT INTO g_chats (chat_id,title,en,ts) VALUES (?,?,1,?) ON CONFLICT(chat_id) DO UPDATE SET en=1, title=excluded.title').bind(c.id, c.title || '', Math.floor(Date.now() / 1000)).run();
  chatCache.delete(c.id);
  await notifyOwners(env, '✅ Бот добавлен в чат «' + esc(c.title || c.id) + '» и <b>включён</b>.');
}

// ---------- панели настроек ----------
const B = (text, data) => ({ text, callback_data: data });
const back = (to) => [B('⬅ Назад', 's:' + (to || 'main'))];
async function panelMain(env) {
  const cfg = await getCfg(env);
  const tot = cfg.prizes.filter((p) => p.on).reduce((a, p) => a + p.chance, 0);
  const ch = await env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(en),0) AS e FROM g_chats').first();
  const pend = (await env.DB.prepare("SELECT COUNT(*) AS n FROM g_wins WHERE status='pending'").first()).n;
  const t = '⚙️ <b>Настройки GiftBot</b>\n' + LN + '\nСтатус: ' + (cfg.on ? '🟢 включён' : '🔴 выключен') + '\n🎁 Призов: <b>' + cfg.prizes.filter((p) => p.on).length + '</b> · общий шанс <b>' + pct(tot) + '</b> на сообщение\n📦 Лимит: ' + limitText(cfg) + '\n🛡 Сообщение от ' + cfg.minLen + ' символов · пауза ' + cfg.cool + ' с\n💬 Чатов включено: <b>' + ch.e + '</b> из ' + ch.n + '\n⏳ Ждут подарка: <b>' + pend + '</b>';
  return { text: t, kb: { inline_keyboard: [
    [B(cfg.on ? '🔴 Выключить бота' : '🟢 Включить бота', 's:tog')],
    [B('🎁 Призы и шансы', 's:pr'), B('📦 Лимиты', 's:lim')],
    [B('🛡 Защита', 's:prot'), B('💬 Чаты', 's:ch')],
    [B('🏆 Победители' + (pend ? ' (' + pend + ')' : ''), 's:win'), B('✍ Тексты', 's:txt')],
    [B('📊 Статистика', 's:st')],
    [B('👤 Приз от: ' + (cfg.creator || 'не задано'), 's:tc')],
    [B('💾 Сохранить', 's:save')]] } };
}
const limitText = (cfg) => (cfg.cap > 0 ? cfg.cap + ' в сутки' : 'без общего лимита') + ' · ' + ({ day: '1 на человека в сутки', once: '1 на человека за всё время', none: 'без лимита на человека' })[cfg.per];
async function panelPrizes(env) {
  const cfg = await getCfg(env);
  const t = '🎁 <b>Призы и шансы</b>\n' + LN + '\n' + (cfg.prizes.length ? cfg.prizes.map((p) => (p.on ? '🟢 ' : '🔴 ') + esc(p.name) + ' — ' + p.stars + ' ⭐ — <b>' + pct(p.chance) + '</b> (' + oneIn(p.chance) + ')').join('\n') : 'Призов пока нет.') + '\n\nШанс считается на каждое подходящее сообщение. Выбери приз, чтобы изменить.';
  return { text: t, kb: { inline_keyboard: cfg.prizes.map((p) => [B((p.on ? '🟢 ' : '🔴 ') + p.name + ' · ' + pct(p.chance), 's:p:' + p.id)]).concat([[B('➕ Добавить приз', 's:pa')], back()]) } };
}
const CHANCES = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5];
async function panelPrize(env, id) {
  const cfg = await getCfg(env), p = cfg.prizes.find((x) => x.id === id);
  if (!p) return panelPrizes(env);
  const rows = [];
  for (let i = 0; i < CHANCES.length; i += 4) rows.push(CHANCES.slice(i, i + 4).map((c) => B((Math.abs(c - p.chance) < 1e-9 ? '✅ ' : '') + pct(c), 's:pc:' + id + ':' + c)));
  return { text: '🎁 <b>' + esc(p.name) + '</b>\n' + LN + '\nЦена: <b>' + p.stars + ' ⭐</b>\nШанс: <b>' + pct(p.chance) + '</b> (' + oneIn(p.chance) + ')\nСтатус: ' + (p.on ? '🟢 участвует' : '🔴 выключен') + '\n\nВыбери шанс кнопкой или введи своё число.',
    kb: { inline_keyboard: rows.concat([[B('✍ Свой шанс', 's:pcm:' + id)], [B('✏ Название', 's:pn:' + id), B('⭐ Цена', 's:ps:' + id)], [B(p.on ? '🔴 Выключить' : '🟢 Включить', 's:pt:' + id), B('🗑 Удалить', 's:pd:' + id)], back('pr')]) } };
}
async function panelLimits(env) {
  const cfg = await getCfg(env);
  const mk = (arr, cur, pre) => arr.map((n) => B((n === cur ? '✅ ' : '') + (n === 0 ? '∞' : n), pre + n));
  return { text: '📦 <b>Лимиты подарков</b>\n' + LN + '\nВсего подарков в сутки: <b>' + (cfg.cap > 0 ? cfg.cap : 'без лимита') + '</b>\nНа одного человека: <b>' + ({ day: '1 в сутки', once: '1 за всё время', none: 'без лимита' })[cfg.per] + '</b>\n\nСутки считаются по времени Бишкека.',
    kb: { inline_keyboard: [mk([1, 3, 5, 10], cfg.cap, 's:lc:'), mk([20, 50, 100, 0], cfg.cap, 's:lc:'), [B('✍ Своё число', 's:lcm')],
      [B((cfg.per === 'day' ? '✅ ' : '') + '1 в сутки', 's:lu:day'), B((cfg.per === 'once' ? '✅ ' : '') + '1 всего', 's:lu:once'), B((cfg.per === 'none' ? '✅ ' : '') + 'без лимита', 's:lu:none')], back()] } };
}
async function panelProt(env) {
  const cfg = await getCfg(env);
  const mk = (arr, cur, pre, suf) => arr.map((n) => B((n === cur ? '✅ ' : '') + n + suf, pre + n));
  return { text: '🛡 <b>Защита от накрутки</b>\n' + LN + '\nМинимальная длина сообщения: <b>' + cfg.minLen + '</b> символов\nПауза между попытками одного человека: <b>' + cfg.cool + ' с</b>\n\nПересланные сообщения, сообщения ботов и команды не участвуют.',
    kb: { inline_keyboard: [mk([0, 3, 5, 10, 20], cfg.minLen, 's:ml:', ''), mk([10, 30, 60, 300, 900], cfg.cool, 's:cd:', ' с'), back()] } };
}
async function panelChats(env) {
  const rows = (await env.DB.prepare('SELECT chat_id,title,en FROM g_chats ORDER BY ts DESC LIMIT 12').all()).results || [];
  return { text: '💬 <b>Чаты</b>\n' + LN + '\n' + (rows.length ? 'Нажми на чат, чтобы включить или выключить. 🚪 — бот выйдет из чата.\nНовые чаты, куда бота добавил кто-то кроме вас, бот покидает сам.' : 'Бота ещё не добавляли в чаты.'),
    kb: { inline_keyboard: rows.map((r) => [B((r.en ? '🟢 ' : '🔴 ') + (r.title || r.chat_id), 's:cht:' + r.chat_id), B('🚪', 's:chl:' + r.chat_id)]).concat([back()]) } };
}
async function panelWins(env) {
  const pend = (await env.DB.prepare("SELECT * FROM g_wins WHERE status='pending' ORDER BY id DESC LIMIT 8").all()).results || [];
  const hist = (await env.DB.prepare("SELECT * FROM g_wins WHERE status!='pending' ORDER BY id DESC LIMIT 5").all()).results || [];
  let t = '🏆 <b>Победители</b>\n' + LN + '\n<b>Ждут подарка:</b>\n' + (pend.length ? pend.map((w) => '#' + w.id + ' ' + esc(w.name) + (w.uname ? ' (@' + esc(w.uname) + ')' : '') + ' — ' + esc(w.prize)).join('\n') : 'никого 🎉');
  if (hist.length) t += '\n\n<b>Последние обработанные:</b>\n' + hist.map((w) => (w.status === 'sent' ? '✅ ' : '❌ ') + '#' + w.id + ' ' + esc(w.name) + ' — ' + esc(w.prize)).join('\n');
  return { text: t, kb: { inline_keyboard: pend.map((w) => [B('✅ #' + w.id + ' ' + w.name.slice(0, 18) + ' отправлен', 's:wd:' + w.id), B('❌', 's:wn:' + w.id)]).concat([back()]) } };
}
async function panelText(env) {
  const cfg = await getCfg(env);
  return { text: '✍ <b>Тексты</b>\n' + LN + '\nПодпись создателя: <b>' + (cfg.creator ? esc(cfg.creator) : 'не задана («создателя»)') + '</b>\n\n<b>Текст поздравления:</b>\n' + cfg.tpl + '\n\nМожно использовать: {winner} {prize} {stars} {creator}',
    kb: { inline_keyboard: [[B('✏ Подпись создателя', 's:tc')], [B('✏ Текст поздравления', 's:tt')], [B('↩ Вернуть стандартный текст', 's:tr')], back()] } };
}
async function panelStats(env) {
  const day = dayKey();
  const a = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(stars),0) AS s FROM g_wins WHERE status!='cancel'").first();
  const d = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(stars),0) AS s FROM g_wins WHERE day=? AND status!='cancel'").bind(day).first();
  const per = (await env.DB.prepare("SELECT prize, COUNT(*) AS n FROM g_wins WHERE status!='cancel' GROUP BY prize ORDER BY n DESC LIMIT 8").all()).results || [];
  return { text: '📊 <b>Статистика</b>\n' + LN + '\nСегодня: <b>' + d.n + '</b> призов (' + d.s + ' ⭐)\nВсего: <b>' + a.n + '</b> призов (' + a.s + ' ⭐)' + (per.length ? '\n\n<b>По призам:</b>\n' + per.map((p) => esc(p.prize) + ' — ' + p.n).join('\n') : ''), kb: { inline_keyboard: [back()] } };
}
async function panel(env, name) {
  return ({ main: panelMain, pr: panelPrizes, lim: panelLimits, prot: panelProt, ch: panelChats, win: panelWins, txt: panelText, st: panelStats })[name](env);
}

// ---------- кнопки ----------
async function ans(env, cq, text) { await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) }); }
async function show(env, cq, p) {
  await tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: p.text, parse_mode: 'HTML', reply_markup: p.kb, link_preview_options: { is_disabled: true } });
}
async function ask(env, cq, st, text) {
  await env.DB.prepare('INSERT OR REPLACE INTO g_state (uid,st) VALUES (?,?)').bind(cq.from.id, JSON.stringify(st)).run();
  await tg(env, 'sendMessage', { chat_id: cq.message.chat.id, text: text + '\n\n<i>Отмена: /cancel</i>', parse_mode: 'HTML' });
}
async function onCallback(env, cq) {
  if (!isOwner(env, cq.from.id) || !cq.message) return ans(env, cq);
  const a = String(cq.data || '').split(':'), cfg = await getCfg(env);
  if (a[0] === 'w') {
    const w = await markWin(env, Number(a[2]), a[1] === 'ok' ? 'sent' : 'cancel');
    if (!w) { await ans(env, cq, 'Уже обработано'); return; }
    await ans(env, cq, a[1] === 'ok' ? 'Отмечено: отправлено' : 'Отменено');
    await tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: (cq.message.text || '') + '\n\n' + (a[1] === 'ok' ? '✅ Подарок отправлен' : '❌ Отменено'), reply_markup: { inline_keyboard: [] } });
    return;
  }
  if (a[0] !== 's') return ans(env, cq);
  const k = a[1]; let next = null, toast = '';
  if (['main', 'pr', 'lim', 'prot', 'ch', 'win', 'txt', 'st'].includes(k)) next = k;
  else if (k === 'save') { toast = '✅ Все настройки сохранены'; next = 'main'; }
  else if (k === 'tog') { cfg.on = !cfg.on; await saveCfg(env, cfg); next = 'main'; }
  else if (k === 'p') { await ans(env, cq); return show(env, cq, await panelPrize(env, Number(a[2]))); }
  else if (k === 'pc') { const p = cfg.prizes.find((x) => x.id === Number(a[2])); if (p) { p.chance = Number(a[3]); await saveCfg(env, cfg); } await ans(env, cq, 'Шанс: ' + pct(a[3])); return show(env, cq, await panelPrize(env, Number(a[2]))); }
  else if (k === 'pt') { const p = cfg.prizes.find((x) => x.id === Number(a[2])); if (p) { p.on = !p.on; await saveCfg(env, cfg); } await ans(env, cq); return show(env, cq, await panelPrize(env, Number(a[2]))); }
  else if (k === 'pd') { cfg.prizes = cfg.prizes.filter((x) => x.id !== Number(a[2])); await saveCfg(env, cfg); toast = 'Приз удалён'; next = 'pr'; }
  else if (k === 'pcm') { await ans(env, cq); return ask(env, cq, { t: 'pc', id: Number(a[2]) }, '✍ Введи шанс в процентах, например <code>0.25</code> (от 0.0001 до 100).'); }
  else if (k === 'pn') { await ans(env, cq); return ask(env, cq, { t: 'pn', id: Number(a[2]) }, '✏ Введи новое название приза (до 30 символов), например <code>🧸 Мишка</code>.'); }
  else if (k === 'ps') { await ans(env, cq); return ask(env, cq, { t: 'ps', id: Number(a[2]) }, '⭐ Введи цену приза в звёздах, например <code>15</code>.'); }
  else if (k === 'pa') { await ans(env, cq); return ask(env, cq, { t: 'pa1' }, '➕ Введи название нового приза (до 30 символов), например <code>💝 Сердце</code>.'); }
  else if (k === 'lc') { cfg.cap = Number(a[2]); await saveCfg(env, cfg); next = 'lim'; }
  else if (k === 'lu') { cfg.per = a[2]; await saveCfg(env, cfg); next = 'lim'; }
  else if (k === 'lcm') { await ans(env, cq); return ask(env, cq, { t: 'lc' }, '✍ Введи, сколько подарков можно выдать за сутки (0 — без лимита).'); }
  else if (k === 'ml') { cfg.minLen = Number(a[2]); await saveCfg(env, cfg); next = 'prot'; }
  else if (k === 'cd') { cfg.cool = Number(a[2]); await saveCfg(env, cfg); next = 'prot'; }
  else if (k === 'cht') {
    const id = Number(a[2]), r = await env.DB.prepare('SELECT en FROM g_chats WHERE chat_id=?').bind(id).first();
    await env.DB.prepare('UPDATE g_chats SET en=? WHERE chat_id=?').bind(r && r.en ? 0 : 1, id).run(); chatCache.delete(id);
    toast = r && r.en ? 'Чат выключен' : 'Чат включён'; next = 'ch';
  } else if (k === 'chl') { const id = Number(a[2]); await tg(env, 'leaveChat', { chat_id: id }); await env.DB.prepare('DELETE FROM g_chats WHERE chat_id=?').bind(id).run(); chatCache.delete(id); toast = 'Бот вышел из чата'; next = 'ch'; }
  else if (k === 'wd' || k === 'wn') { const w = await markWin(env, Number(a[2]), k === 'wd' ? 'sent' : 'cancel'); toast = w ? (k === 'wd' ? 'Отмечено: отправлено' : 'Отменено') : 'Уже обработано'; next = 'win'; }
  else if (k === 'tc') { await ans(env, cq); return ask(env, cq, { t: 'tc' }, '👤 От кого приз? Введи ник, например <code>@username</code>. Он подставится вместо {creator}: «мишка от @username». Отправь «-», чтобы убрать.'); }
  else if (k === 'tt') { await ans(env, cq); return ask(env, cq, { t: 'tt' }, '✏ Введи новый текст поздравления. Можно использовать {winner} {prize} {stars} {creator} и HTML (<code>&lt;b&gt;жирный&lt;/b&gt;</code>).'); }
  else if (k === 'tr') { cfg.tpl = DEF.tpl; await saveCfg(env, cfg); toast = 'Текст сброшен'; next = 'txt'; }
  if (!next) return ans(env, cq);
  await ans(env, cq, toast);
  return show(env, cq, await panel(env, next));
}

// ---------- личка ----------
async function onPrivate(env, msg) {
  if (!msg.from || !isOwner(env, msg.from.id)) return; // всем остальным — тишина
  const text = (msg.text || '').trim(), chat = msg.chat.id;
  const send = (t, kb) => tg(env, 'sendMessage', { chat_id: chat, text: t, parse_mode: 'HTML', ...(kb ? { reply_markup: kb } : {}) });
  if (/^\/diag/i.test(text)) {
    const me = await tg(env, 'getMe'), wh = await tg(env, 'getWebhookInfo'), cfg0 = await getCfg(env);
    const chs = (await env.DB.prepare('SELECT title,en FROM g_chats ORDER BY ts DESC LIMIT 10').all()).results || [];
    const w = wh.result || {}, today = (await env.DB.prepare("SELECT COUNT(*) AS n FROM g_wins WHERE day=? AND status!='cancel'").bind(dayKey()).first()).n;
    return send('🩺 <b>Диагностика</b>\n' + LN + '\nБот: @' + esc(me.ok ? me.result.username : '?') + '\nВидит все сообщения в группах: ' + (me.ok && me.result.can_read_all_group_messages ? '✅ да' : '❌ <b>нет</b> (BotFather → /setprivacy → Disable, потом добавь бота в чат заново)') + '\nВебхук: ' + (w.url ? '✅ задан' : '❌ не задан (открой /setup)') + ', ожидает: ' + (w.pending_update_count || 0) + (w.last_error_message ? '\n⚠️ Последняя ошибка: ' + esc(w.last_error_message) : '') + '\nОбновления: ' + esc((w.allowed_updates || ['все']).join(', ')) + '\n\nБот: ' + (cfg0.on ? '🟢' : '🔴') + ' · шанс ' + pct(cfg0.prizes.filter((p) => p.on).reduce((a, p) => a + p.chance, 0)) + ' · ' + limitText(cfg0) + '\nПобед сегодня: ' + today + '\n\n<b>Чаты:</b>\n' + (chs.length ? chs.map((c) => (c.en ? '🟢 ' : '🔴 ') + esc(c.title)).join('\n') : 'бота пока не видели ни в одном чате (проверь приватность и добавь в чат заново)'));
  }
  if (/^\/cancel/i.test(text)) { await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(msg.from.id).run(); return send('Ок, отменил.'); }
  if (/^\/(start|settings)|^(settings|настройки)$/i.test(text)) {
    await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(msg.from.id).run();
    const p = await panelMain(env); return send(p.text, p.kb);
  }
  const s = await env.DB.prepare('SELECT st FROM g_state WHERE uid=?').bind(msg.from.id).first();
  if (!s) return send('Открой настройки: /settings');
  let st; try { st = JSON.parse(s.st); } catch (e) { return send('Открой настройки: /settings'); }
  const cfg = await getCfg(env), num = (x) => Number(String(x).replace(',', '.').trim());
  const done = async (note) => { await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(msg.from.id).run(); await send(note); };
  if (st.t === 'pc') {
    const v = num(text); if (!(v > 0 && v <= 100)) return send('Нужно число от 0.0001 до 100, например <code>0.25</code>.');
    const p = cfg.prizes.find((x) => x.id === st.id); if (p) { p.chance = v; await saveCfg(env, cfg); }
    await done('✅ Шанс: ' + pct(v) + ' (' + oneIn(v) + ')'); const pp = await panelPrize(env, st.id); return send(pp.text, pp.kb);
  }
  if (st.t === 'pn') {
    if (!text || text.length > 30) return send('Название до 30 символов.');
    const p = cfg.prizes.find((x) => x.id === st.id); if (p) { p.name = text; await saveCfg(env, cfg); }
    await done('✅ Название изменено'); const pp = await panelPrize(env, st.id); return send(pp.text, pp.kb);
  }
  if (st.t === 'ps') {
    const v = Math.round(num(text)); if (!(v >= 1 && v <= 1000000)) return send('Введи цену целым числом, например <code>15</code>.');
    const p = cfg.prizes.find((x) => x.id === st.id); if (p) { p.stars = v; await saveCfg(env, cfg); }
    await done('✅ Цена: ' + v + ' ⭐'); const pp = await panelPrize(env, st.id); return send(pp.text, pp.kb);
  }
  if (st.t === 'pa1') {
    if (!text || text.length > 30) return send('Название до 30 символов.');
    await env.DB.prepare('INSERT OR REPLACE INTO g_state (uid,st) VALUES (?,?)').bind(msg.from.id, JSON.stringify({ t: 'pa2', name: text })).run();
    return send('⭐ Сколько звёзд стоит «' + esc(text) + '»? Введи число, например <code>15</code>.');
  }
  if (st.t === 'pa2') {
    const v = Math.round(num(text)); if (!(v >= 1 && v <= 1000000)) return send('Введи цену целым числом, например <code>15</code>.');
    await env.DB.prepare('INSERT OR REPLACE INTO g_state (uid,st) VALUES (?,?)').bind(msg.from.id, JSON.stringify({ t: 'pa3', name: st.name, stars: v })).run();
    return send('🎲 Какой шанс выпадения в процентах? Например <code>0.1</code>.');
  }
  if (st.t === 'pa3') {
    const v = num(text); if (!(v > 0 && v <= 100)) return send('Нужно число от 0.0001 до 100, например <code>0.1</code>.');
    const id = cfg.nid++; cfg.prizes.push({ id, name: st.name, stars: st.stars, chance: v, on: true }); await saveCfg(env, cfg);
    await done('✅ Приз добавлен: ' + esc(st.name) + ' — ' + st.stars + ' ⭐ — ' + pct(v)); const pp = await panelPrizes(env); return send(pp.text, pp.kb);
  }
  if (st.t === 'lc') {
    const v = Math.round(num(text)); if (!(v >= 0 && v <= 100000)) return send('Введи целое число от 0 (без лимита) и выше.');
    cfg.cap = v; await saveCfg(env, cfg); await done('✅ Лимит: ' + (v > 0 ? v + ' в сутки' : 'без лимита')); const pp = await panelLimits(env); return send(pp.text, pp.kb);
  }
  if (st.t === 'tc') {
    cfg.creator = text === '-' ? '' : (/^[A-Za-z0-9_]{4,32}$/.test(text) ? '@' + text : text.slice(0, 60)); await saveCfg(env, cfg); await done('✅ Подпись: ' + (cfg.creator ? esc(cfg.creator) : 'убрана')); const pp = await panelText(env); return send(pp.text, pp.kb);
  }
  if (st.t === 'tt') {
    if (text.length < 5 || text.length > 800) return send('Текст от 5 до 800 символов.');
    cfg.tpl = text; await saveCfg(env, cfg); await done('✅ Текст изменён'); const pp = await panelText(env); return send(pp.text, pp.kb);
  }
  return send('Открой настройки: /settings');
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('no', { status: 403 });
      let u; try { u = await req.json(); } catch (e) { return new Response('ok'); }
      try {
        await ensureSchema(env);
        if (u.message) {
          const t = u.message.chat && u.message.chat.type;
          if (t === 'group' || t === 'supergroup') await onGroup(env, u.message);
          else if (t === 'private') await onPrivate(env, u.message);
        } else if (u.callback_query) await onCallback(env, u.callback_query);
        else if (u.my_chat_member) await onMyChatMember(env, u.my_chat_member);
      } catch (e) { console.log('error', e && e.stack || e); }
      return new Response('ok');
    }
    if (url.pathname === '/setup') {
      if (url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      await ensureSchema(env);
      const out = {};
      out.webhook = await tg(env, 'setWebhook', { url: url.origin + '/webhook', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query', 'my_chat_member'], drop_pending_updates: true });
      out.commands = await tg(env, 'setMyCommands', { commands: [{ command: 'settings', description: 'Настройки бота' }], scope: { type: 'all_private_chats' } });
      return new Response(JSON.stringify(out, null, 1), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('GiftBot: работает');
  },
};
