// MPlay giftbot gift3.js — случайные подарки за сообщения + розыгрыш «кого не перебили»
const CREATORS = [5611440354, 5885442628];
const isCre = (env, id) => CREATORS.includes(Number(id)) || String(env.CREATORS || '').split(',').map(Number).includes(Number(id));
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
async function tg(env, method, body) {
  try { const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }); return await r.json(); } catch (e) { return { ok: false }; }
}
let inited = false;
async function init(env) {
  if (inited) return;
  const q = [
    'CREATE TABLE IF NOT EXISTS g_cfg(k TEXT PRIMARY KEY, v TEXT)',
    'CREATE TABLE IF NOT EXISTS g_prize(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, w REAL)',
    'CREATE TABLE IF NOT EXISTS g_win(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, chat INTEGER, uid INTEGER, name TEXT, prize TEXT, kind TEXT)',
    'CREATE TABLE IF NOT EXISTS g_state(uid INTEGER PRIMARY KEY, st TEXT)',
    'CREATE TABLE IF NOT EXISTS g_ga(chat INTEGER PRIMARY KEY, active INTEGER, prize TEXT, dur INTEGER, start_ts INTEGER, last_uid INTEGER, last_name TEXT, last_mid INTEGER, last_ts INTEGER, status_mid INTEGER, status_ts INTEGER, title TEXT, uname TEXT)',
  ];
  for (const s of q) await env.DB.prepare(s).run();
  inited = true;
}
const cfgGet = async (env, k, d) => { const r = await env.DB.prepare('SELECT v FROM g_cfg WHERE k=?').bind(k).first(); return r ? r.v : d; };
const cfgSet = (env, k, v) => env.DB.prepare('INSERT OR REPLACE INTO g_cfg(k,v) VALUES(?,?)').bind(k, String(v)).run();
async function getCfg(env) {
  const seeded = await cfgGet(env, 'seeded', '0');
  if (seeded !== '1') { await env.DB.prepare('INSERT INTO g_prize(name,w) VALUES(?,?)').bind('🧸 Мишка (15 ⭐)', 100).run(); await cfgSet(env, 'seeded', '1'); }
  return { on: (await cfgGet(env, 'on', '1')) === '1', chance: Number(await cfgGet(env, 'chance', '0.5')), limit: Number(await cfgGet(env, 'limit', '0')), given: Number(await cfgGet(env, 'given', '0')), cp: (await cfgGet(env, 'cp', '0')) === '1' };
}
const who = u => u.username ? '@' + u.username : `<a href="tg://user?id=${u.id}">${esc([u.first_name, u.last_name].filter(Boolean).join(' ') || 'участник')}</a>`;
const plain = u => [u.first_name, u.last_name].filter(Boolean).join(' ') + (u.username ? ' (@' + u.username + ')' : '') + ' · id ' + u.id;
const msgLink = (chat, mid) => { const s = String(chat.id); if (chat.username) return `https://t.me/${chat.username}/${mid}`; if (s.startsWith('-100')) return `https://t.me/c/${s.slice(4)}/${mid}`; return ''; };
const dm = (env, text, extra = {}) => Promise.all(CREATORS.concat(String(env.CREATORS || '').split(',').map(Number).filter(Boolean)).filter((v, i, a) => a.indexOf(v) === i).map(id => tg(env, 'sendMessage', { chat_id: id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })));
function fmtDur(s) {
  s = Math.max(0, Math.round(s)); const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; const p = [];
  if (d) p.push(d + ' д'); if (h) p.push(h + ' ч'); if (m) p.push(m + ' мин'); if (x && !d && !h) p.push(x + ' сек'); return p.join(' ') || '0 сек';
}
function parseDur(str) {
  let t = 0, any = false; const re = /(\d+)\s*(сек|с|s|мин|м|m|час|ч|h|дн|д|d)?/gi; let m, rest = str;
  const mm = str.match(/^((?:\d+\s*(?:сек|с|s|мин|м|m|час|ч|h|дн|д|d)\s*)+|\d+)/i); if (!mm) return null;
  const head = mm[0]; rest = str.slice(head.length).trim();
  while ((m = re.exec(head))) { const n = Number(m[1]); const u = (m[2] || 'м').toLowerCase(); t += n * (/^(с|s|сек)$/.test(u) ? 1 : /^(м|m|мин)$/.test(u) ? 60 : /^(ч|h|час)$/.test(u) ? 3600 : 86400); any = true; }
  return any ? { sec: t, rest } : null;
}
// ---------- настройки ----------
async function settingsView(env) {
  const c = await getCfg(env); const pr = (await env.DB.prepare('SELECT * FROM g_prize ORDER BY id').all()).results;
  const sw = pr.reduce((a, p) => a + p.w, 0);
  const txt = `⚙️ <b>Настройки подарков</b>\n\nСтатус: ${c.on ? '🟢 включён' : '🔴 выключен'}\n🎲 Шанс на сообщение: <b>${c.chance}%</b>\n🎁 Лимит подарков: <b>${c.limit ? c.given + ' / ' + c.limit : 'без лимита (выдано ' + c.given + ')'}</b>\n🏁 Создатели участвуют: <b>${c.cp ? 'да' : 'нет'}</b>\n\n<b>Призы</b> (шанс среди призов):\n${pr.length ? pr.map(p => `• ${esc(p.name)} — ${(p.w / sw * 100).toFixed(1)}%`).join('\n') : 'нет призов, случайные подарки не выдаются'}\n\n🏁 Розыгрыш в чате: <code>/giveaway 10м Приз</code> (последний не перебитый победит), <code>/stopgiveaway</code> — отмена.`;
  const kb = [[{ text: c.on ? '🔴 Выключить' : '🟢 Включить', callback_data: 't' }],
    [{ text: '🎲 Шанс', callback_data: 'ch' }, { text: '🎁 Лимит', callback_data: 'lim' }],
    [{ text: '📋 Призы', callback_data: 'pr' }, { text: '♻️ Сбросить счётчик', callback_data: 'rs' }],
    [{ text: c.cp ? '🏁 Создатели участвуют: да' : '🏁 Создатели участвуют: нет', callback_data: 'cp' }]];
  return { txt, kb };
}
const showSettings = async (env, chat, mid) => { const v = await settingsView(env); const b = { chat_id: chat, text: v.txt, parse_mode: 'HTML', reply_markup: { inline_keyboard: v.kb } }; return mid ? tg(env, 'editMessageText', { ...b, message_id: mid }) : tg(env, 'sendMessage', b); };
async function onCallback(env, q) {
  const uid = q.from.id; if (!isCre(env, uid)) return tg(env, 'answerCallbackQuery', { callback_query_id: q.id });
  const chat = q.message.chat.id, mid = q.message.message_id, d = q.data; const c = await getCfg(env);
  const back = [[{ text: '← Назад', callback_data: 'm' }]];
  await tg(env, 'answerCallbackQuery', { callback_query_id: q.id });
  const edit = (text, kb) => tg(env, 'editMessageText', { chat_id: chat, message_id: mid, text, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } });
  if (d === 't') { await cfgSet(env, 'on', c.on ? 0 : 1); return showSettings(env, chat, mid); }
  if (d === 'cp') { await cfgSet(env, 'cp', c.cp ? 0 : 1); return showSettings(env, chat, mid); }
  if (d === 'rs') { await cfgSet(env, 'given', 0); return showSettings(env, chat, mid); }
  if (d === 'm') { await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(uid).run(); return showSettings(env, chat, mid); }
  if (d === 'ch') return edit('🎲 Шанс, что на одно сообщение выпадет подарок (в %):', [[0.1, 0.5, 1, 2, 5].map(x => ({ text: x + '%', callback_data: 'c:' + x })), [{ text: '✏️ Своё число', callback_data: 'ci' }], ...back]);
  if (d.startsWith('c:')) { await cfgSet(env, 'chance', Number(d.slice(2))); return showSettings(env, chat, mid); }
  if (d === 'ci') { await env.DB.prepare('INSERT OR REPLACE INTO g_state(uid,st) VALUES(?,?)').bind(uid, 'chance').run(); return edit('Напиши шанс в % числом, например <code>0.25</code> (от 0 до 100):', back); }
  if (d === 'lim') return edit('🎁 Сколько всего подарков можно выдать (0 = без лимита):', [[0, 5, 10, 20, 50, 100].map(x => ({ text: x ? String(x) : '∞', callback_data: 'l:' + x })), [{ text: '✏️ Своё число', callback_data: 'li' }], ...back]);
  if (d.startsWith('l:')) { await cfgSet(env, 'limit', Number(d.slice(2))); return showSettings(env, chat, mid); }
  if (d === 'li') { await env.DB.prepare('INSERT OR REPLACE INTO g_state(uid,st) VALUES(?,?)').bind(uid, 'limit').run(); return edit('Напиши лимит числом (0 = без лимита):', back); }
  if (d === 'pr' || d.startsWith('pd:')) {
    if (d.startsWith('pd:')) await env.DB.prepare('DELETE FROM g_prize WHERE id=?').bind(Number(d.slice(3))).run();
    const pr = (await env.DB.prepare('SELECT * FROM g_prize ORDER BY id').all()).results;
    return edit('📋 <b>Призы</b>\nНажми на приз, чтобы удалить. Добавить: «➕» и пришли <code>Название; вес</code>, например <code>🧸 Мишка; 70</code>. Чем больше вес, тем чаще выпадает.', [...pr.map(p => [{ text: `🗑 ${p.name} (вес ${p.w})`, callback_data: 'pd:' + p.id }]), [{ text: '➕ Добавить приз', callback_data: 'pa' }], ...back]);
  }
  if (d === 'pa') { await env.DB.prepare('INSERT OR REPLACE INTO g_state(uid,st) VALUES(?,?)').bind(uid, 'prize').run(); return edit('Пришли приз в формате <code>Название; вес</code>\nнапример <code>🧸 Мишка (15 ⭐); 70</code>', back); }
}
async function onPrivate(env, m) {
  const uid = m.from.id; if (!isCre(env, uid)) return;
  const text = (m.text || '').trim();
  if (/^\/(start|settings)(@\w+)?$/i.test(text)) { await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(uid).run(); return showSettings(env, m.chat.id); }
  const st = await env.DB.prepare('SELECT st FROM g_state WHERE uid=?').bind(uid).first();
  if (!st || !text) return;
  if (st.st === 'chance') { const n = Number(text.replace(',', '.').replace('%', '')); if (!(n >= 0 && n <= 100)) return tg(env, 'sendMessage', { chat_id: m.chat.id, text: 'Нужно число от 0 до 100' }); await cfgSet(env, 'chance', n); }
  else if (st.st === 'limit') { const n = Math.floor(Number(text)); if (!(n >= 0)) return tg(env, 'sendMessage', { chat_id: m.chat.id, text: 'Нужно целое число ≥ 0' }); await cfgSet(env, 'limit', n); }
  else if (st.st === 'prize') {
    const i = text.lastIndexOf(';'); const name = (i > 0 ? text.slice(0, i) : text).trim().slice(0, 80); const w = i > 0 ? Number(text.slice(i + 1).replace(',', '.')) : 100;
    if (!name || !(w > 0)) return tg(env, 'sendMessage', { chat_id: m.chat.id, text: 'Формат: Название; вес (вес — число больше 0)' });
    await env.DB.prepare('INSERT INTO g_prize(name,w) VALUES(?,?)').bind(name, w).run();
  }
  await env.DB.prepare('DELETE FROM g_state WHERE uid=?').bind(uid).run();
  return showSettings(env, m.chat.id);
}
// ---------- розыгрыш «последний не перебитый» ----------
async function finishGa(env, ga, now) {
  const r = await env.DB.prepare('UPDATE g_ga SET active=0 WHERE chat=? AND active=1 AND last_ts+dur*1000<=?').bind(ga.chat, now).run();
  if (!(r.meta && r.meta.changes)) return false;
  if (ga.status_mid) await tg(env, 'deleteMessage', { chat_id: ga.chat, message_id: ga.status_mid });
  if (!ga.last_uid) {
    await tg(env, 'sendMessage', { chat_id: ga.chat, text: `⌛ Розыгрыш «${esc(ga.prize)}» закончился: никто не написал.`, parse_mode: 'HTML' });
    await dm(env, `⌛ Розыгрыш «${esc(ga.prize)}» в чате «${esc(ga.title)}» закончился без участников.`);
    return true;
  }
  const mention = ga.uname ? '@' + ga.uname : `<a href="tg://user?id=${ga.last_uid}">${esc(ga.last_name)}</a>`;
  await tg(env, 'sendMessage', { chat_id: ga.chat, text: `🎉 <b>Поздравляем!</b> ${mention} никто не перебил за ${fmtDur(ga.dur)} и он выигрывает <b>${esc(ga.prize)}</b>! 🏆`, parse_mode: 'HTML', reply_to_message_id: ga.last_mid || undefined, allow_sending_without_reply: true });
  await env.DB.prepare('INSERT INTO g_win(ts,chat,uid,name,prize,kind) VALUES(?,?,?,?,?,?)').bind(now, ga.chat, ga.last_uid, ga.last_name, ga.prize, 'giveaway').run();
  const link = ga.chat < 0 && String(ga.chat).startsWith('-100') ? `\nhttps://t.me/c/${String(ga.chat).slice(4)}/${ga.last_mid}` : '';
  await dm(env, `🏆 <b>Розыгрыш завершён</b>\nЧат: ${esc(ga.title)}\nПриз: <b>${esc(ga.prize)}</b>\nПобедитель: ${esc(ga.last_name)}${ga.uname ? ' (@' + esc(ga.uname) + ')' : ''}\nID: <code>${ga.last_uid}</code>\nПрофиль: tg://user?id=${ga.last_uid}${link}`);
  return true;
}
async function onGroup(env, m) {
  const now = Date.now(); const chat = m.chat; const u = m.from; if (!u || u.is_bot || m.sender_chat) return;
  const text = (m.text || m.caption || '').trim();
  const cmd = (text.match(/^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/) || []);
  const creator = isCre(env, u.id);
  if (creator && cmd[1] === 'giveaway') {
    const arg = (cmd[2] || '').trim(); const p = parseDur(arg);
    if (!p || p.sec < 10 || p.sec > 7 * 86400 || !p.rest) return tg(env, 'sendMessage', { chat_id: chat.id, text: 'Формат: /giveaway 10м Приз\nВремя: 30с, 10м, 2ч, 1ч30м (от 10 секунд до 7 дней)', reply_to_message_id: m.message_id });
    const old = await env.DB.prepare('SELECT * FROM g_ga WHERE chat=? AND active=1').bind(chat.id).first();
    if (old) await tg(env, 'deleteMessage', { chat_id: chat.id, message_id: old.status_mid });
    const r = await tg(env, 'sendMessage', { chat_id: chat.id, parse_mode: 'HTML', text: `🏁 <b>Розыгрыш!</b>\nПриз: <b>${esc(p.rest)}</b>\n\nПиши в чат! С каждым сообщением таймер начинается заново на <b>${fmtDur(p.sec)}</b>. Если тебя никто не перебьёт за это время, приз твой! 🔥` });
    await env.DB.prepare('INSERT OR REPLACE INTO g_ga(chat,active,prize,dur,start_ts,last_uid,last_name,last_mid,last_ts,status_mid,status_ts,title,uname) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').bind(chat.id, 1, p.rest, p.sec, now, 0, '', 0, now, r.result ? r.result.message_id : 0, now, chat.title || '', '').run();
    await env.DB.prepare('UPDATE g_ga SET status_ts=0 WHERE chat=?').bind(chat.id).run();
    return;
  }
  if (creator && cmd[1] === 'stopgiveaway') {
    const old = await env.DB.prepare('SELECT * FROM g_ga WHERE chat=? AND active=1').bind(chat.id).first();
    if (!old) return;
    await env.DB.prepare('UPDATE g_ga SET active=0 WHERE chat=?').bind(chat.id).run();
    if (old.status_mid) await tg(env, 'deleteMessage', { chat_id: chat.id, message_id: old.status_mid });
    return tg(env, 'sendMessage', { chat_id: chat.id, text: '🛑 Розыгрыш отменён.' });
  }
  const c = await getCfg(env);
  const can = c.cp || !creator;
  // активный розыгрыш
  const ga = await env.DB.prepare('SELECT * FROM g_ga WHERE chat=? AND active=1').bind(chat.id).first();
  if (ga) {
    if (ga.last_ts + ga.dur * 1000 <= now) { await finishGa(env, ga, now); }
    else if (can && !text.startsWith('/')) {
      const up = await env.DB.prepare('UPDATE g_ga SET last_uid=?,last_name=?,last_mid=?,last_ts=?,uname=? WHERE chat=? AND active=1 AND last_ts<=?').bind(u.id, [u.first_name, u.last_name].filter(Boolean).join(' ') || 'участник', m.message_id, now, u.username || '', chat.id, now).run();
      if (up.meta && up.meta.changes && now - (ga.status_ts || 0) > 2000) {
        await env.DB.prepare('UPDATE g_ga SET status_ts=? WHERE chat=?').bind(now, chat.id).run();
        const r = await tg(env, 'sendMessage', { chat_id: chat.id, parse_mode: 'HTML', text: `🔥 ${who(u)} перебил! До конца осталось <b>${fmtDur(ga.dur)}</b>`, reply_to_message_id: m.message_id, allow_sending_without_reply: true, disable_notification: true });
        if (ga.status_mid) await tg(env, 'deleteMessage', { chat_id: chat.id, message_id: ga.status_mid });
        if (r.result) await env.DB.prepare('UPDATE g_ga SET status_mid=? WHERE chat=?').bind(r.result.message_id, chat.id).run();
      }
      return;
    }
  }
  // случайный подарок
  if (!c.on || !can || text.startsWith('/') || !(c.chance > 0)) return;
  if (c.limit && c.given >= c.limit) return;
  if (Math.random() * 100 >= c.chance) return;
  const pr = (await env.DB.prepare('SELECT * FROM g_prize ORDER BY id').all()).results; if (!pr.length) return;
  let x = Math.random() * pr.reduce((a, p) => a + p.w, 0), pick = pr[pr.length - 1]; for (const p of pr) { x -= p.w; if (x < 0) { pick = p; break; } }
  await cfgSet(env, 'given', c.given + 1);
  await env.DB.prepare('INSERT INTO g_win(ts,chat,uid,name,prize,kind) VALUES(?,?,?,?,?,?)').bind(now, chat.id, u.id, plain(u), pick.name, 'random').run();
  await tg(env, 'sendMessage', { chat_id: chat.id, parse_mode: 'HTML', text: `🎁 ${who(u)}, тебе выпал подарок: <b>${esc(pick.name)}</b>! Поздравляем! 🎉`, reply_to_message_id: m.message_id, allow_sending_without_reply: true });
  const l = msgLink(chat, m.message_id);
  await dm(env, `🎁 <b>Выпал подарок</b>\nЧат: ${esc(chat.title || '')}\nПриз: <b>${esc(pick.name)}</b>\nКому: ${esc(plain(u))}\nПрофиль: tg://user?id=${u.id}${l ? '\n' + l : ''}\nВыдано: ${c.given + 1}${c.limit ? ' / ' + c.limit : ''}`);
}
async function onUpdate(env, up) {
  if (up.callback_query) return onCallback(env, up.callback_query);
  const m = up.message; if (!m) return;
  if (m.chat.type === 'private') return onPrivate(env, m);
  if (m.chat.type === 'group' || m.chat.type === 'supergroup') return onGroup(env, m);
}
async function cron(env) {
  await init(env); const now = Date.now();
  const rows = (await env.DB.prepare('SELECT * FROM g_ga WHERE active=1 AND last_ts+dur*1000<=?').bind(now).all()).results;
  for (const g of rows) await finishGa(env, g, now);
}
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/setup') {
      const r = await tg(env, 'setWebhook', { url: url.origin + '/webhook', allowed_updates: ['message', 'callback_query'], secret_token: env.WEBHOOK_SECRET || undefined, drop_pending_updates: true });
      return J(r);
    }
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (env.WEBHOOK_SECRET && req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) return J({ ok: false }, 403);
      let up; try { up = await req.json(); } catch { return J({ ok: true }); }
      await init(env);
      try { await onUpdate(env, up); } catch (e) { console.log('err', e && e.stack || e); }
      return J({ ok: true });
    }
    return new Response('giftbot ok');
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(cron(env)); },
};
export const __test = { parseDur, fmtDur, onUpdate, cron, init };
