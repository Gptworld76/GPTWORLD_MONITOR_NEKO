// Схема: Paper-плагины -> Velocity-плагин -> (HTTPS push) -> этот бот. Команды идут обратно в ответе на push.
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { Bot, InlineKeyboard, webhookCallback } from 'grammy';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url)), env = process.env;
const startedAt = Date.now();
const SERVERS = JSON.parse(fs.readFileSync(path.join(dir, 'servers.json'))).filter(s => s.enabled);
const ADMINS = (env.ADMIN_IDS || '').split(',').map(Number).filter(Boolean);
const GROUP = env.GROUP_ID, PUBLIC = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL;
const role = id => ADMINS.includes(id) ? 'admin' : null;
const BLOCK = /^\/?(op|deop|stop|end|ban-ip|whitelist\s+off)\b/i;
const find = q => SERVERS.find(s => s.id === q || s.name.toLowerCase() === (q || '').toLowerCase());
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const audit = (u, a) => { const l = JSON.stringify({ t: new Date().toISOString(), user: u, a }); console.log('AUDIT', l); fs.appendFile(path.join(dir, 'audit.log'), l + '\n', () => {}); };

/* ---------- NEKO phrase engine: 2,250 phrases in 15 event categories ---------- */
const phraseFile = path.join(dir, 'gptworldmonitor_anime_phrases_2250(1).json');
const phraseSettingsFile = path.join(dir, 'phrase-settings.json');
let phraseBank = {}, phraseSettings = { enabled: true, style: 'all' }, phraseLast = {};
try { phraseBank = JSON.parse(fs.readFileSync(phraseFile, 'utf8')); } catch (e) { console.log('phrases file:', e.message); }
try { phraseSettings = { ...phraseSettings, ...JSON.parse(fs.readFileSync(phraseSettingsFile, 'utf8')) }; } catch {}
function savePhraseSettings() { fs.writeFile(phraseSettingsFile, JSON.stringify(phraseSettings, null, 2), () => {}); }
function getPhrase(category, vars = {}) {
  if (!phraseSettings.enabled) return '';
  const list = phraseBank[category]; if (!Array.isArray(list) || !list.length) return '';
  let item = list[Math.floor(Math.random() * list.length)];
  if (list.length > 1 && item === phraseLast[category]) item = list[(list.indexOf(item) + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length];
  phraseLast[category] = item;
  return item.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => esc(vars[k] ?? `{${k}}`));
}
function withPhrase(category, base, vars = {}) { const q = getPhrase(category, vars); return q ? `${base}\n\n💬 <i>${q}</i>` : base; }

/* ---------- данные от Velocity ---------- */
const stats = {}, seen = {}, logs = {}, cmdQ = {}, state = {}, subs = new Set();
const playerEventsFile = path.join(dir, 'player-events.json');
let playerTrail = []; try { playerTrail = JSON.parse(fs.readFileSync(playerEventsFile, 'utf8')); if (!Array.isArray(playerTrail)) playerTrail = []; } catch {}
const playerLocations = new Map(); let playerSnapshotReady = false;
function recordPlayerEvent(kind, player, from, to, ping = null) {
  const ev = { t: Date.now(), kind, player, from: from || null, to: to || null, ping };
  playerTrail.push(ev); if (playerTrail.length > 2000) playerTrail.shift(); fs.writeFile(playerEventsFile, JSON.stringify(playerTrail), () => {});
  const icon = kind === 'join' ? '🐾' : kind === 'leave' ? '🚪' : '💗';
  const text = kind === 'join' ? `${icon} <b>${esc(player)}</b> зашёл на сеть · ${esc(to || 'сервер')}` : kind === 'leave' ? `${icon} <b>${esc(player)}</b> вышел из сети · ${esc(from || 'сервер')}` : `${icon} <b>${esc(player)}</b>: ${esc(from || '?')} → ${esc(to || '?')}`;
  tellAll(`${text}\n🕒 ${nowStr()}`);
}
const shut = {}, intent = {}, down = {}; // сигнал выключения от плагина / намерение (бот сам остановил или перезапустил) / когда упал
const queue = (id, c) => (cmdQ[id] ||= []).push({ c, t: Date.now() });
const drain = id => { const o = (cmdQ[id] || []).filter(x => Date.now() - x.t < 90000).map(x => x.c); cmdQ[id] = []; return o; }; // старые команды не выполняем
function pushLog(id, l) {
  (logs[id] ||= []).push(l); if (logs[id].length > 300) logs[id].shift();
  subs.forEach(f => f(id, l));
  if (/Exception|Can't keep up|CRASH|FATAL/i.test(l)) notify(id, id + 'e', `🧨 <b>${find(id).name}</b>: ${esc(l.slice(0, 300))}`);
}

/* ---------- опциональный API панели (нужен только для start) ---------- */
async function panelPower(sid, signal) {
  const r = await fetch(`${env.PANEL_URL}/api/client/servers/${sid}/power`, { method: 'POST', body: JSON.stringify({ signal }),
    headers: { Authorization: `Bearer ${env.PANEL_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' } });
  if (!r.ok) throw new Error('panel ' + r.status);
}
async function power(s, sig) {
  if (sig !== 'start') intent[s.id] = { kind: sig, t: Date.now() };
  if (sig === 'start') tell(s.id, withPhrase('server_start', `▶️ <b>${esc(s.name)}</b>: получена команда запуска. Проверяю доступность...`, { server: s.name }));
  if (sig === 'stop') tell(s.id, withPhrase('server_stop', `⏹ <b>${esc(s.name)}</b>: запрошено штатное выключение.`, { server: s.name }));
  if (s.panel_id && env.PANEL_URL) return panelPower(s.panel_id, sig);
  if (sig === 'start') throw new Error('для start нужен API панели (panel_id + PANEL_URL)');
  queue(s.id, s.type === 'velocity' ? 'end' : sig === 'stop' ? 'stop' : 'restart');
}
const say = (s, t) => queue(s.id, `say ${t}`);
async function restart(s, warn = true) {
  if (warn && s.type !== 'velocity') for (const [n, wait] of [[60, 30], [30, 20], [10, 10]]) { say(s, `Рестарт сервера через ${n} секунд!`); await sleep(wait * 1000); }
  return power(s, 'restart');
}
setInterval(() => {
  const hm = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: env.TZ_NAME || 'Europe/Moscow' }).format(new Date());
  SERVERS.forEach(s => { if (s.restart_at === hm && cool['rs' + s.id] !== hm) { cool['rs' + s.id] = hm; restart(s).catch(() => {}); } });
}, 20000);

/* ---------- привязки тем (bind), хранятся в закреплённом сообщении группы ---------- */
const BK = 'NYAN-BINDS:', bindFile = path.join(dir, 'binds.json');
let binds = {}, dash = {}, bindMsg = null; // dash: ключ темы -> id сообщения-панели
const keyOf = (chat, thread) => `${chat}:${thread || 0}`;
const isNet = v => v === 'network' || v === 'all';
const thr = m => (m?.is_topic_message ? m.message_thread_id : 0);
const bot = new Bot(env.BOT_TOKEN || 'x');
async function loadBinds() {
  try { const j = JSON.parse(fs.readFileSync(bindFile)); if (j.b) { binds = j.b; dash = j.d || {}; } else binds = j; } catch {}
  if (!GROUP) return;
  try { const c = await bot.api.getChat(GROUP); const t = c.pinned_message?.text;
    if (t?.startsWith(BK)) { const j = JSON.parse(t.slice(BK.length)); if (j.b) { binds = j.b; dash = j.d || {}; } else binds = j; bindMsg = c.pinned_message.message_id; } } catch (e) { console.log('loadBinds', e.message); }
}
async function saveBinds() {
  fs.writeFile(bindFile, JSON.stringify({ b: binds, d: dash }), () => {}); if (!GROUP) return;
  const text = BK + JSON.stringify({ b: binds, d: dash });
  try {
    if (bindMsg) await bot.api.editMessageText(GROUP, bindMsg, text);
    else { const m = await bot.api.sendMessage(GROUP, text, { disable_notification: true }); await bot.api.pinChatMessage(GROUP, m.message_id, { disable_notification: true }); bindMsg = m.message_id; }
  } catch (e) { if (!/not modified/i.test(e.message)) console.log('saveBinds', e.message); }
}
function tell(sid, text) { // в темы, привязанные к серверу (или ко всем); если привязок нет — админам в ЛС
  const t = Object.entries(binds).filter(([, v]) => v === sid || isNet(v)).map(([k]) => k.split(':'));
  if (!t.length) return ADMINS.forEach(id => bot.api.sendMessage(id, text, { parse_mode: 'HTML' }).catch(() => {}));
  t.forEach(([c, th]) => bot.api.sendMessage(c, text, { parse_mode: 'HTML', ...(+th ? { message_thread_id: +th } : {}) }).catch(() => {}));
}

/* ---------- мониторинг и алерты ---------- */
const hist = {}, last = {}, cool = {}, pendingUp = {}, peaks = {};
const tcp = (host, port) => new Promise(res => {
  const t = Date.now(), c = net.connect({ host, port, timeout: 3000 }, () => { c.destroy(); res(Date.now() - t); });
  c.on('error', () => res(null)); c.on('timeout', () => { c.destroy(); res(null); });
});
const dur = ms => { const s = Math.round(ms / 1000); return s < 60 ? s + ' сек' : Math.round(s / 60) + ' мин'; };
function tellAll(text) { // события сети идут в основную группу либо в явно привязанные network-темы
  const t = Object.entries(binds).filter(([, v]) => isNet(v)).map(([k]) => k.split(':'));
  if (!t.length) { if (GROUP) return bot.api.sendMessage(GROUP, text, { parse_mode: 'HTML' }).catch(() => {}); return ADMINS.forEach(id => bot.api.sendMessage(id, text, { parse_mode: 'HTML' }).catch(() => {})); }
  t.forEach(([c, th]) => bot.api.sendMessage(c, text, { parse_mode: 'HTML', ...(+th ? { message_thread_id: +th } : {}) }).catch(() => {}));
}
const TZ = env.TZ_NAME || 'Europe/Moscow';
const nowStr = () => new Intl.DateTimeFormat('ru-RU', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());
const dayStr = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
const human = sec => { sec = Math.round(sec || 0); const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60); return d ? `${d}д ${h}ч` : h ? `${h}ч ${m}м` : `${m}м`; };
const avgPing = d => d?.players?.length ? Math.round(d.players.reduce((a, p) => a + p.ping, 0) / d.players.length) : null;
const tpsIcon = t => t == null ? '⚪' : t >= 18 ? '🟢' : t >= 15 ? '🟡' : '🔴';
const pct = d => d.ram_max ? Math.round(d.ram / d.ram_max * 100) : null;
const label = s => esc(s.name) + (s.desc ? ` <i>(${esc(s.desc)})</i>` : '');
function trackPeak(id, d) { const day = dayStr(); if (!peaks[id] || peaks[id].d !== day) peaks[id] = { d: day, v: 0 }; if ((d.online_count ?? 0) > peaks[id].v) peaks[id].v = d.online_count; }
function advice(d) { // 💡 подсказки по состоянию сервера
  const a = [], t = d.tps?.[0], ap = avgPing(d);
  if (t != null && t < 15) a.push('TPS сильно просел: проверь чанки/сущности или сделай рестарт'); else if (t != null && t < 18) a.push('TPS ниже нормы, следи за нагрузкой');
  if (pct(d) > 90) a.push('почти вся RAM занята');
  if (d.entities > 5000) a.push(`много сущностей (${d.entities})`);
  if (d.uptime > 172800 && t != null && t < 19.5) a.push('давно без рестарта');
  if (ap > 200) a.push(`высокий пинг игроков (~${ap} мс)`);
  if (d.latency > 300) a.push('медленный отклик сервера');
  return a;
}
function serverText(s) {
  const d = state[s.id]; if (!d) return `⏳ <b>${label(s)}</b>: данных пока нет`;
  const t = d.tps?.[0], ap = avgPing(d), L = [];
  L.push(`${d.online ? '🟢' : '🔴'} <b>${label(s)}</b> · ${d.online ? 'онлайн' : 'выключен'}\n🕒 обновлено ${nowStr()}`);
  L.push(`👥 Онлайн: <b>${d.online_count ?? '—'}</b>${d.max_players ? '/' + d.max_players : ''} · пик за сутки: ${peaks[s.id]?.v ?? '—'}`);
  if (d.tps) L.push(`⚡ TPS: ${tpsIcon(t)} <b>${d.tps.map(x => x.toFixed(1)).join(' / ')}</b> · MSPT ${d.mspt?.toFixed(1) ?? '—'}`);
  L.push(`📶 Пинг до сервера: <b>${d.latency ?? '—'} мс</b>${ap != null ? ` · игроки в среднем ${ap} мс` : ''}`);
  if (d.ram) L.push(`🧠 RAM: ${Math.round(d.ram)}${d.ram_max ? '/' + Math.round(d.ram_max) : ''} МБ${pct(d) != null ? ` (${pct(d)}%)` : ''} · 🔥 CPU ${d.cpu != null ? Math.round(d.cpu) + '%' : '—'}`);
  if (d.uptime) L.push(`⏱ Аптайм: ${human(d.uptime)}${d.chunks != null ? ` · 🧩 ${d.chunks} чанков · 🐮 ${d.entities} сущностей` : ''}`);
  if (d.backends?.length) L.push('🔀 ' + d.backends.map(b => `${esc(b.name)} ${b.count}`).join(' · '));
  if (d.version) L.push(`📦 ${esc(d.version)}`);
  if (d.players?.length) L.push('\n👤 ' + d.players.slice(0, 25).map(p => `${esc(p.name)} (${p.ping})`).join(', '));
  const adv = advice(d); if (adv.length) L.push('\n💡 ' + adv.join('; '));
  return L.join('\n').slice(0, 4000);
}
function networkText() {
  const v = SERVERS.find(x => x.type === 'velocity'), vd = v && state[v.id];
  const total = vd?.online_count ?? SERVERS.reduce((a, x) => a + (state[x.id]?.online_count || 0), 0), up = SERVERS.filter(x => state[x.id]?.online).length;
  const L = [`🌐 <b>Сеть</b> · 🕒 ${nowStr()}`, `👥 На сети: <b>${total}</b> · серверов в сети: ${up}/${SERVERS.length}\n`];
  for (const x of SERVERS) {
    const d = state[x.id]; if (!d) { L.push(`⏳ <b>${label(x)}</b>`); continue; }
    const t = d.tps?.[0], ap = avgPing(d);
    L.push(`${d.online ? '🟢' : '🔴'} <b>${label(x)}</b> 👥 ${d.online_count ?? '—'}${d.max_players ? '/' + d.max_players : ''}` + (t != null ? ` · ⚡${tpsIcon(t)}${t.toFixed(1)}` : '') + ` · 📶 ${d.latency ?? '—'}мс` + (ap != null ? ` (🎮${ap})` : '') + (pct(d) != null ? ` · 🧠 ${pct(d)}%` : '') + (d.uptime ? ` · ⏱ ${human(d.uptime)}` : ''));
    if (d.backends?.length) L.push('   ↳ ' + d.backends.map(b => `${esc(b.name)} ${b.count}`).join(' · '));
  }
  const tips = SERVERS.flatMap(x => { const d = state[x.id]; return d?.online ? advice(d).map(a => `${esc(x.name)}: ${a}`) : []; });
  if (tips.length) L.push('\n💡 ' + tips.slice(0, 6).join('\n💡 '));
  return L.join('\n').slice(0, 4000);
}
function playersText(id) {
  const vel = SERVERS.find(x => x.type === 'velocity'), list = (id === 'net' ? state[vel?.id]?.players : state[id]?.players) || [];
  return list.length ? '👥 <b>Игроки</b>\n' + list.slice(0, 60).map(p => `${esc(p.name)}${p.server ? ' · ' + esc(p.server) : ''} — ${p.ping} мс`).join('\n') : 'Никого онлайн 🐾';
}
const dashKb = t => t === 'net' ? new InlineKeyboard().text('🔃 Обновить', 'db:u:net').text('👥 Игроки сети', 'db:p:net')
  : new InlineKeyboard().text('🔄 Рестарт', 'db:r:' + t).text('💻 Консоль', 'db:c:' + t).row().text('👥 Игроки', 'db:p:' + t).text('🔃 Обновить', 'db:u:' + t);
async function refreshDash(key) { // одно сообщение-панель на тему, редактируется каждые 30 сек
  const tgt = binds[key]; if (!tgt) return;
  const [chat, th] = key.split(':'), net = isNet(tgt), x = net ? null : find(tgt); if (!net && !x) return;
  const text = net ? networkText() : serverText(x), kb = dashKb(net ? 'net' : x.id);
  try {
    if (dash[key]) await bot.api.editMessageText(chat, dash[key], text, { parse_mode: 'HTML', reply_markup: kb });
    else { const m = await bot.api.sendMessage(chat, text, { parse_mode: 'HTML', reply_markup: kb, ...(+th ? { message_thread_id: +th } : {}) }); dash[key] = m.message_id; saveBinds(); }
  } catch (e) {
    if (/not modified/i.test(e.message)) return;
    if (/not found|can't be edited|to edit/i.test(e.message)) { delete dash[key]; saveBinds(); } else if (/429|Too Many Requests/i.test(e.message)) { const m = /retry after (\d+)/i.exec(e.message); dashPause = Date.now() + ((m ? +m[1] : 15) + 5) * 1000; } else console.log('dash', e.message);
  }
}
let dashPause = 0; // при 429 от Telegram все правки панелей приостанавливаются на retry_after + 5 c
async function refreshAll() { for (const k of Object.keys(binds)) { if (Date.now() < dashPause) return; await refreshDash(k); await sleep(1500); } }
function dropDash(k) { if (dash[k]) bot.api.deleteMessage(k.split(':')[0], dash[k]).catch(() => {}); delete dash[k]; }

function flip(s, up, prev, cur) { // сообщения о включении/выключении (только в темы network)
  const now = Date.now(), at = nowStr();
  if (up) {
    const dn = down[s.id], d = cur || {}; delete down[s.id];
    const was = !dn ? '' : dn.kind === 'restart' ? `рестарт занял ${dur(now - dn.t)}` : dn.kind === 'crash' ? `лежал ${dur(now - dn.t)} после падения` : `был выключен ${dur(now - dn.t)}`;
    const L = [`🟢 <b>${label(s)}</b> включен, ня~ ✨`, `🕒 ${at}${was ? ' · ' + was : ''}`];
    const bits = [`📶 ${d.latency ?? '—'} мс`]; if (d.tps) bits.push(`⚡ TPS ${d.tps[0].toFixed(1)}`); if (d.online_count != null) bits.push(`👥 ${d.online_count}${d.max_players ? '/' + d.max_players : ''}`);
    L.push(bits.join(' · ')); if (d.version) L.push(`📦 ${esc(d.version)}`);
    return tellAll(withPhrase(dn ? 'recovery' : 'server_online', L.join('\n'), { server: s.name, tps: d.tps?.[0] ?? '—', ping: d.latency ?? '—' }));
  }
  const sh = shut[s.id], it = intent[s.id], recent = x => x && now - x.t < 180000, p = prev || {};
  let kind = 'crash';
  if (recent(sh)) kind = sh.reason === 'restart' || (recent(it) && it.kind === 'restart') ? 'restart' : 'stop';
  else if (recent(it)) kind = it.kind === 'restart' ? 'restart' : 'stop';
  down[s.id] = { t: now, kind };
  const L = [{
    stop: `🔴 <b>${label(s)}</b> выключен, ня~ 🌙 (штатная остановка)`,
    restart: `🔄 <b>${label(s)}</b> перезапускается, мяу~ подожди чуть-чуть 🐾`,
    crash: `💥 <b>${label(s)}</b> упал, ня-а-а! 😿 Это не штатно`,
  }[kind], `🕒 ${at}`];
  const bits = []; if (p.uptime) bits.push(`⏱ проработал ${human(p.uptime)}`); if (p.online_count != null) bits.push(`👥 было ${p.online_count}`); if (p.tps) bits.push(`⚡ последний TPS ${p.tps[0].toFixed(1)}`);
  if (bits.length) L.push(bits.join(' · '));
  if (kind === 'crash') L.push(`💡 Глянь консоль: /console ${s.id}`);
  const phraseKey = kind === 'crash' ? 'server_crash' : kind === 'restart' ? 'server_restart' : 'server_offline';
  tellAll(withPhrase(phraseKey, L.join('\n'), { server: s.name, tps: p.tps?.[0] ?? '—', ping: p.latency ?? '—' }));
}
function notify(sid, key, text, gap = 300000, phraseKey = '') { if (Date.now() - (cool[key] || 0) < gap) return; cool[key] = Date.now(); const d = state[sid] || {}; tell(sid, phraseKey ? withPhrase(phraseKey, text, { tps: d.tps?.[0] ?? '—', ping: d.latency ?? '—', ram: d.ram ?? '—', ram_used: d.ram ?? '—', ram_total: d.ram_max ?? '—', cpu: d.cpu ?? '—', player: key.split(':').slice(1).join(':') || 'игрок', server: find(sid)?.name ?? sid }) : text); }
async function tick() {
  await Promise.all(SERVERS.map(async s => {
    const ms = await tcp(s.host, s.port), sh = shut[s.id], declared = !!sh && sh.t >= (seen[s.id] || 0);
    const fresh = Date.now() - (seen[s.id] || 0) < 30000 && !declared;
    const lastSeenAt = seen[s.id] || null;
    const d = { ...(fresh ? stats[s.id] : {}), id: s.id, name: s.name, type: s.type,
      address: `${s.host}:${s.port}`, latency: ms,
      online: declared ? false : (fresh || ms !== null), linked: fresh,
      lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
      lastSeenAgoSec: lastSeenAt ? Math.max(0, Math.floor((Date.now() - lastSeenAt) / 1000)) : null,
      status: declared ? 'offline' : ((fresh || ms !== null) ? 'online' : 'offline') };
    const prev = state[s.id]; state[s.id] = d; trackPeak(s.id, d);
    if (s.type === 'velocity' && d.players) {
      const current = new Map(d.players.map(p => [p.name, p]));
      if (!playerSnapshotReady) { current.forEach((pl, name) => playerLocations.set(name, { server: pl.server || 'unknown', ping: pl.ping, seen: Date.now() })); playerSnapshotReady = true; }
      else {
        for (const [name, pl] of current) {
          const destination = pl.server || 'unknown', old = playerLocations.get(name);
          if (!old) recordPlayerEvent('join', name, null, destination, pl.ping);
          else if (old.server !== destination) recordPlayerEvent('move', name, old.server, destination, pl.ping);
          playerLocations.set(name, { server: destination, ping: pl.ping, seen: Date.now() });
        }
        for (const [name, old] of [...playerLocations]) if (!current.has(name)) { recordPlayerEvent('leave', name, old.server, null, old.ping); playerLocations.delete(name); }
      }
    } const h = (hist[s.id] ||= []); const pg = (d.players || []).map(p => p.ping).filter(x => typeof x === 'number' && x >= 0); h.push({ t: Date.now(), tps: d.tps?.[0] ?? null, n: d.online_count ?? null, mspt: d.mspt ?? null, ram: d.ram ?? null, cpu: d.cpu ?? null, ping: pg.length ? Math.round(pg.reduce((a, x) => a + x, 0) / pg.length) : null, lat: d.latency ?? null }); if (h.length > 5760) h.shift();
    if (last[s.id] !== undefined && last[s.id] !== d.online) { if (d.online) pendingUp[s.id] = Date.now(); else { delete pendingUp[s.id]; flip(s, false, prev); } }
    last[s.id] = d.online;
    if (pendingUp[s.id] && (d.linked || Date.now() - pendingUp[s.id] > 25000)) { delete pendingUp[s.id]; flip(s, true, null, d); } // ждём первые данные плагина, чтобы в сообщении были TPS и онлайн
    if (d.tps && d.tps[0] < 15) notify(s.id, s.id + 't', `⚠️ <b>${s.name}</b>: TPS ${d.tps[0].toFixed(1)} · MSPT ${d.mspt?.toFixed(1) ?? '—'}`, 300000, 'tps');
    if (prev?.tps?.[0] != null && prev.tps[0] < 18 && d.tps?.[0] >= 18) notify(s.id, s.id + 'tr', `🟢 <b>${s.name}</b>: TPS восстановился до ${d.tps[0].toFixed(1)}`, 60000, 'recovery');
    if (d.ram_max && d.ram / d.ram_max > 0.92) notify(s.id, s.id + 'r', `⚠️ <b>${s.name}</b>: RAM ${Math.round(d.ram)}/${Math.round(d.ram_max)} MB (${pct(d)}%)`, 300000, 'memory');
    if (prev && pct(prev) > 90 && pct(d) != null && pct(d) < 80) notify(s.id, s.id + 'rr', `🟢 <b>${s.name}</b>: нагрузка RAM снизилась до ${pct(d)}%`, 60000, 'recovery');
    if (d.latency != null && d.latency > 300) notify(s.id, s.id + 'p', `📶 <b>${s.name}</b>: высокий пинг ${d.latency} мс`, 300000, 'high_ping');
    if (d.cpu != null && d.cpu > 90) notify(s.id, s.id + 'cpu', `🔥 <b>${s.name}</b>: высокая загрузка CPU ${Math.round(d.cpu)}%`, 300000, 'cpu');
  }));
}

/* ---------- бот ---------- */
bot.use(async (ctx, next) => {
  const priv = ctx.chat?.type === 'private';
  if (!priv && GROUP && String(ctx.chat?.id) !== String(GROUP)) return;
  ctx.role = role(ctx.from?.id) || 'viewer';
  return next();
});
const adminOnly = ctx => { if (ctx.role === 'admin' || ADMINS.includes(ctx.from?.id)) return true; ctx.reply('🔒 Эта функция доступна только владельцу по Telegram ID, мяу~'); return false; };
function pick(ctx, text = '') { // сервер из первого слова или из привязки темы
  const [w, ...r] = text.trim().split(/\s+/), named = find(w);
  if (named) return { s: named, rest: r.join(' ') };
  const b = binds[keyOf(ctx.chat.id, thr(ctx.message))];
  return { s: b && !isNet(b) ? find(b) : null, rest: text.trim() };
}
const fmt = d => `${d.online ? '🟢' : '🔴'} <b>${d.name}</b> — ${d.online_count ?? '?'} онл · TPS ${d.tps ? d.tps[0].toFixed(1) : '—'} · RAM ${d.ram ? Math.round(d.ram) + 'MB' : '—'}${d.linked === false && d.online ? ' · нет плагина' : ''}`;

bot.command('start', ctx => ctx.chat.type === 'private'
  ? ctx.reply('Ня~ 🐾 Открой панель кнопкой ниже. Команды: /help', { reply_markup: new InlineKeyboard().webApp('🌸 Открыть панель', PUBLIC) })
  : ctx.reply('Ня~ 🐾 Привяжи тему: /bind. Mini App открывается в личке с ботом.'));
bot.command('help', ctx => ctx.reply('🌸 GPTWORLD NEKO COMMANDS\n/stats [сервер] · /status · /server · /players · /ping\n/network · /history [сервер] · /recommend [сервер] · /uptime [сервер]\n\n🔒 Только владелец: /cmd · /say · /console · /events · /restart · /start_server · /stop_server · /bind · /unbind · /phrases\nВ теме сервера имя можно не писать.'));
bot.command('chatid', ctx => ctx.reply(`chat id: <code>${ctx.chat.id}</code>`, { parse_mode: 'HTML' }));

bot.command('bind', ctx => { if (!adminOnly(ctx)) return;
  if (ctx.chat.type === 'private') return ctx.reply('Команду /bind пиши в теме группы 🐾');
  const a = ctx.match.trim().toLowerCase(), k = keyOf(ctx.chat.id, thr(ctx.message));
  if (!a) { const kb = new InlineKeyboard(); SERVERS.forEach((x, i) => { kb.text(x.name, 'bd:' + x.id); if (i % 2) kb.row(); }); kb.row().text('🌐 Сеть (network)', 'bd:network');
    return ctx.reply('К чему привязать эту тему?', { reply_markup: kb }); }
  const net = ['network', 'all', 'сеть'].includes(a), x = find(a);
  if (!net && !x) return ctx.reply('Нет такого сервера. Варианты: network, ' + SERVERS.map(v => v.id).join(', '));
  dropDash(k); binds[k] = net ? 'network' : x.id; saveBinds(); ctx.reply(`✅ Тема привязана: ${net ? '🌐 Сеть' : x.name}. Сейчас появится панель, ня~`); setTimeout(() => refreshDash(k), 800);
});
bot.callbackQuery(/^bd:(.+)$/, async ctx => {
  if (!adminOnly(ctx)) return ctx.answerCallbackQuery('Нет доступа');
  const m = ctx.callbackQuery.message, k = keyOf(m.chat.id, thr(m)), x = find(ctx.match[1]);
  dropDash(k); binds[k] = x ? x.id : 'network'; saveBinds();
  await ctx.answerCallbackQuery('Готово'); ctx.editMessageText(`✅ Тема привязана: ${x ? x.name : '🌐 Сеть'}. Сейчас появится панель, ня~`); setTimeout(() => refreshDash(k), 800);
});
bot.command('unbind', ctx => { if (!adminOnly(ctx)) return; const k = keyOf(ctx.chat.id, thr(ctx.message)); dropDash(k); delete binds[k]; saveBinds(); ctx.reply('Тема отвязана'); });
bot.command('binds', ctx => ctx.reply(Object.entries(binds).map(([k, v]) => `${k} → ${v}`).join('\n') || 'Привязок нет'));

bot.command('status', ctx => { const { s } = pick(ctx, ctx.match);
  ctx.reply((s ? [s] : SERVERS).map(x => fmt(state[x.id] || { name: x.name })).join('\n'), { parse_mode: 'HTML' }); });
/* /tps и /online: только по выбранному серверу (/tps hub, /online anarchy, либо кнопкой; в привязанной теме берётся её сервер) */
const tpsText = x => { const d = state[x.id];
  if (x.type === 'velocity') return `⚡ <b>${esc(x.name)}</b>: у прокси Velocity нет TPS, выбери Paper-сервер`;
  if (!d?.online) return `🔴 <b>${esc(x.name)}</b> выключен`;
  if (!d.tps) return `⚪ <b>${esc(x.name)}</b>: нет данных от плагина`;
  return `${tpsIcon(d.tps[0])} <b>${esc(x.name)}</b>\n⚡ TPS: <b>${d.tps.map(v => v.toFixed(1)).join(' / ')}</b> (1м / 5м / 15м)\n🕒 MSPT: ${d.mspt != null ? d.mspt.toFixed(1) : '—'}`; };
const onlineText = x => { const d = state[x.id];
  if (!d?.online) return `🔴 <b>${esc(x.name)}</b> выключен`;
  if (d.online_count == null) return `⚪ <b>${esc(x.name)}</b>: нет данных от плагина`;
  let t = `👥 <b>${esc(x.name)}</b>: ${d.online_count}${d.max_players ? '/' + d.max_players : ''}`;
  if (x.type === 'velocity' && d.backends?.length) t += '\n' + d.backends.map(b => `• ${esc(b.name)}: ${b.count}`).join('\n');
  const names = (d.players || []).map(p => esc(p.name)).join(', '); if (names) t += `\n${names}`; return t; };
const chooser = kind => ctx => { const { s } = pick(ctx, ctx.match);
  if (s) return ctx.reply((kind === 'tps' ? tpsText : onlineText)(s), { parse_mode: 'HTML' });
  const kb = new InlineKeyboard(); SERVERS.filter(x => !(kind === 'tps' && x.type === 'velocity')).forEach((x, i, a) => { kb.text(x.name, `${kind}:${x.id}`); if (i % 2 || i === a.length - 1) kb.row(); });
  return ctx.reply(kind === 'tps' ? '⚡ Выбери сервер:' : '👥 Выбери сервер:', { reply_markup: kb }); };
bot.command('tps', chooser('tps')); bot.command('online', chooser('online'));
bot.callbackQuery(/^(tps|online):(.+)$/, async ctx => { await ctx.answerCallbackQuery().catch(() => {}); const x = find(ctx.match[2]); if (x) await ctx.reply((ctx.match[1] === 'tps' ? tpsText : onlineText)(x), { parse_mode: 'HTML' }); });
bot.command('stats', ctx => { const { s } = pick(ctx, ctx.match); const targets = s ? [s] : SERVERS; const total = state[SERVERS.find(x => x.type === 'velocity')?.id]?.online_count ?? targets.reduce((n,x)=>n+(state[x.id]?.online_count||0),0); const lines = targets.map(x => { const d=state[x.id]||{}; const ram=d.ram==null?'—':`${Math.round(d.ram)}${d.ram_max?'/'+Math.round(d.ram_max):''} MB${pct(d)!=null?' ('+pct(d)+'%)':''}`; return `${d.online?'🟢':'🔴'} <b>${esc(x.name)}</b> · ${d.online?'ВКЛ':'ВЫКЛ'}\n👥 Онлайн: ${d.online_count??'—'}${d.max_players?'/'+d.max_players:''} · ⚡ TPS: ${d.tps?.[0]?.toFixed(1)??'—'} · MSPT: ${d.mspt?.toFixed?.(1)??'—'}\n📶 Пинг сервера: ${d.latency??'—'} мс · игроков: ${avgPing(d)??'—'} мс\n🧠 RAM: ${ram} · CPU: ${d.cpu==null?'—':Math.round(d.cpu)+'%'}`; }); ctx.reply(`🌸 <b>GPTWORLD NEKO · СТАТИСТИКА</b>\n👥 Онлайн сети: <b>${total}</b> · узлов: ${SERVERS.filter(x=>state[x.id]?.online).length}/${SERVERS.length}\n\n${lines.join('\n\n')}`, {parse_mode:'HTML'}); });
bot.command('server', ctx => { const { s } = pick(ctx, ctx.match), d = s && state[s.id]; if (!d) return ctx.reply('/server <имя>');
  ctx.reply(`${fmt(d)}\n${d.address} · ${d.latency ?? '—'} ms · MSPT ${d.mspt?.toFixed?.(1) ?? '—'} · CPU ${d.cpu != null ? Math.round(d.cpu) + '%' : '—'}\n${d.version || ''}`, { parse_mode: 'HTML' }); });
bot.command('players', ctx => { const { s } = pick(ctx, ctx.match), d = s && state[s.id];
  ctx.reply(d?.players?.length ? d.players.map(p => `${p.name}${p.server ? ' · ' + p.server : ''} — ${p.ping}ms`).join('\n') : 'Никого / нет данных'); });
bot.command('ping', ctx => ctx.reply(SERVERS.map(s => `${s.name}: ${state[s.id]?.latency ?? '✖'} ms`).join('\n')));

bot.command('network', ctx => ctx.reply(networkText(), { parse_mode: 'HTML' }));
bot.command('recommend', ctx => { const { s } = pick(ctx, ctx.match), list = (s ? [s] : SERVERS).map(x => { const d = state[x.id]; return `• <b>${esc(x.name)}</b>: ${d ? (advice(d).join('; ') || 'всё стабильно ♡') : 'нет свежих данных'}`; }); ctx.reply('💡 <b>Диагностика GPTWORLD</b>\n' + list.join('\n'), { parse_mode: 'HTML' }); });
bot.command('uptime', ctx => { const { s } = pick(ctx, ctx.match); ctx.reply((s ? [s] : SERVERS).map(x => `⏱ ${x.name}: ${state[x.id]?.uptime ? human(state[x.id].uptime) : 'нет данных'}`).join('\n')); });
bot.command('pew', ctx => ctx.reply('🐱🔫 пиу-пиу! 💗✨🎉🌸'));
bot.command('history', ctx => { const { s } = pick(ctx, ctx.match); const targets = s ? [s] : SERVERS; const out = targets.map(x => { const a = (hist[x.id] || []).filter(v => Date.now() - v.t <= 3600000 && v.tps != null); if (!a.length) return `${x.name}: пока нет истории TPS`; const vals = a.map(v => v.tps); return `📈 ${x.name} · 1 час\nМин: ${Math.min(...vals).toFixed(1)} · Макс: ${Math.max(...vals).toFixed(1)} · Среднее: ${(vals.reduce((z,v)=>z+v,0)/vals.length).toFixed(1)} TPS\nИзмерений: ${a.length}`; }); ctx.reply(out.join('\n\n')); });
bot.command('events', ctx => { if (!adminOnly(ctx)) return; const { s } = pick(ctx, ctx.match), targets = s ? [s] : SERVERS; const out = targets.flatMap(x => (logs[x.id] || []).slice(-8).map(l => `• ${x.name}: ${String(l).slice(0,180)}`)); ctx.reply(out.slice(-30).join('\n') || 'Событий в буфере пока нет 🐾'); });
bot.command('phrases', ctx => { if (!adminOnly(ctx)) return; const a = ctx.match.trim().toLowerCase(); if (a === 'on') { phraseSettings.enabled = true; savePhraseSettings(); return ctx.reply('🎀 Фразы включены!'); } if (a === 'off') { phraseSettings.enabled = false; savePhraseSettings(); return ctx.reply('🔕 Фразы отключены. Технические уведомления останутся.'); } if (a === 'random') { const keys = Object.keys(phraseBank), k = keys[Math.floor(Math.random()*keys.length)]; return ctx.reply(`🎲 Категория: ${k}\n${getPhrase(k, {tps:'19.8',ping:42,server:'GPTWORLD'}) || 'Фразы выключены'}`); } if (a === 'list') return ctx.reply('🐾 Категории фраз:\n' + Object.entries(phraseBank).map(([k,v])=>`${k}: ${v.length}`).join('\n')); return ctx.reply(`Фразы: ${phraseSettings.enabled ? 'включены' : 'выключены'}\nКатегорий: ${Object.keys(phraseBank).length} · всего: ${Object.values(phraseBank).reduce((n,v)=>n+v.length,0)}\n/phrases on · /phrases off · /phrases random · /phrases list`); });

bot.command('cmd', ctx => { if (!adminOnly(ctx)) return; const { s, rest } = pick(ctx, ctx.match); if (!s || !rest) return ctx.reply('/cmd [сервер] <команда>');
  if (BLOCK.test(rest)) return ctx.reply('Команда заблокирована 🚫'); audit(ctx.from.id, `cmd ${s.id} ${rest}`); queue(s.id, rest); ctx.reply('✅ в очереди (до ~10 сек)'); });
bot.command('say', ctx => { if (!adminOnly(ctx)) return;
  const [w, ...r] = ctx.match.trim().split(/\s+/); let to, text;
  if (w === 'all' || w === 'network') { to = SERVERS.filter(s => s.type !== 'velocity'); text = r.join(' '); }
  else { const p = pick(ctx, ctx.match); to = p.s ? [p.s] : []; text = p.rest; }
  if (!to.length || !text) return ctx.reply('/say [сервер|all] <текст>'); if (to.some(s => s.type === 'velocity')) return ctx.reply('На Velocity нет say 🐾');
  audit(ctx.from.id, `say ${to.map(s => s.id)} ${text}`); to.forEach(s => say(s, text)); ctx.reply('📣 в очереди: ' + to.map(s => s.name).join(', '));
});
bot.command('restart', ctx => { if (!adminOnly(ctx)) return; const { s } = pick(ctx, ctx.match); if (!s) return ctx.reply('/restart [сервер]');
  ctx.reply(`Перезапустить <b>${s.name}</b>?`, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('✅ С предупреждением', 'rs:w:' + s.id).text('⚡ Сразу', 'rs:n:' + s.id).row().text('❌ Нет', 'no') }); });
bot.callbackQuery(/^rs:([wn]):(.+)$/, async ctx => { if (!adminOnly(ctx)) return ctx.answerCallbackQuery('Нет доступа'); const s = find(ctx.match[2]); audit(ctx.from.id, `restart ${s.id}`);
  await ctx.answerCallbackQuery('Запускаю'); await ctx.editMessageText(`🔄 Рестарт ${s.name}...`); restart(s, ctx.match[1] === 'w').catch(e => ctx.reply('❌ ' + e.message)); });
bot.callbackQuery('no', ctx => { ctx.answerCallbackQuery('Отмена'); ctx.deleteMessage().catch(() => {}); });
for (const [cmd, sig] of [['start_server', 'start'], ['stop_server', 'stop']]) bot.command(cmd, ctx => { if (!adminOnly(ctx)) return; const { s } = pick(ctx, ctx.match); if (!s) return ctx.reply(`/${cmd} [сервер]`);
  audit(ctx.from.id, `${sig} ${s.id}`); power(s, sig).then(() => ctx.reply('✅ ' + sig), e => ctx.reply('❌ ' + e.message)); });

const live = new Map();
function reply(ctx, text, opts = {}) { const m = ctx.callbackQuery?.message || ctx.message, th = thr(m); return ctx.api.sendMessage(m.chat.id, text, { ...opts, ...(th ? { message_thread_id: th } : {}) }); }
async function startConsole(ctx, x) {
  const m = ctx.callbackQuery?.message || ctx.message, lk = keyOf(m.chat.id, thr(m)); live.get(lk)?.();
  const kb = new InlineKeyboard().text('⏹ Стоп', 'cs:' + lk), view = () => '<pre>' + (esc((logs[x.id] || []).slice(-20).join('\n').slice(-3500)) || '—') + '</pre>';
  const sent = await reply(ctx, view(), { parse_mode: 'HTML', reply_markup: kb }); let prev = '';
  const iv = setInterval(() => { const t = view(); if (t === prev) return; prev = t; ctx.api.editMessageText(m.chat.id, sent.message_id, t, { parse_mode: 'HTML', reply_markup: kb }).catch(() => {}); }, 4000);
  const stop = () => { clearInterval(iv); live.delete(lk); }; live.set(lk, stop); setTimeout(stop, 300000);
}
bot.command('console', ctx => { if (!adminOnly(ctx)) return; const { s: x } = pick(ctx, ctx.match); if (!x) return ctx.reply('/console [сервер]'); startConsole(ctx, x); });
bot.callbackQuery(/^cs:(.+)$/, ctx => { if (!adminOnly(ctx)) return ctx.answerCallbackQuery('Нет доступа'); live.get(ctx.match[1])?.(); ctx.answerCallbackQuery('Стоп'); });
bot.callbackQuery(/^db:([rcpu]):(.+)$/, async ctx => { // кнопки под панелью
  if (['r','c'].includes(ctx.match[1]) && !adminOnly(ctx)) return ctx.answerCallbackQuery('Нет доступа');
  const m = ctx.callbackQuery.message, [, act, id] = ctx.match, x = id === 'net' ? null : find(id);
  if (act === 'u') { await ctx.answerCallbackQuery('Обновляю'); return refreshDash(keyOf(m.chat.id, thr(m))); }
  if (act === 'p') { await ctx.answerCallbackQuery(); return reply(ctx, playersText(id), { parse_mode: 'HTML' }); }
  if (!x) return ctx.answerCallbackQuery('Это кнопка для темы сервера');
  await ctx.answerCallbackQuery();
  if (act === 'c') return startConsole(ctx, x);
  return reply(ctx, `Перезапустить <b>${x.name}</b>?`, { parse_mode: 'HTML', reply_markup: new InlineKeyboard().text('✅ С предупреждением', 'rs:w:' + x.id).text('⚡ Сразу', 'rs:n:' + x.id).row().text('❌ Нет', 'no') });
});

/* ---------- HTTP: ingest от Velocity + Mini App ---------- */
function checkInit(raw) {
  const p = new URLSearchParams(raw), hash = p.get('hash'); p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(env.BOT_TOKEN).digest();
  if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
  return JSON.parse(p.get('user'));
}
const f = Fastify({ bodyLimit: 2 * 1024 * 1024 });
f.register(fastifyStatic, { root: path.join(dir, 'public') });
// Explicitly serve the Mini App at the service root (https://your-service.onrender.com/).
f.get('/', (req, reply) => reply.sendFile('index.html'));
f.get('/health', () => ({ ok: true, service: 'GPTWORLD MONITOR NEKO', uptimeSec: Math.floor((Date.now() - startedAt) / 1000), time: new Date().toISOString() }));
f.post('/tg', webhookCallback(bot, 'fastify', { secretToken: env.WEBHOOK_SECRET }));
f.post('/api/ingest', (req, reply) => {
  if (!env.INGEST_KEY || req.headers['x-api-key'] !== env.INGEST_KEY) return reply.code(401).send({ error: 'key' });
  const b = req.body || {}, vel = SERVERS.find(s => s.type === 'velocity');
  const put = (id, o) => { if (!o || !find(id)) return; seen[id] = Date.now() - (o.age || 0); if (o.event === 'shutdown') shut[id] = { t: Date.now(), reason: o.reason || 'stop' }; if (o.stats) stats[id] = o.stats; (o.logs || []).forEach(l => pushLog(id, l)); };
  if (vel) put(vel.id, b.velocity); Object.entries(b.servers || {}).forEach(([id, o]) => put(id, o));
  const ids = new Set(Object.keys(b.servers || {})); if (vel && b.velocity) ids.add(vel.id); // отдаём команды только тем, кто сейчас прислал данные (Paper может слать напрямую, без Velocity)
  return { commands: Object.fromEntries([...ids].filter(id => find(id)).map(id => [id, drain(id)]).filter(([, c]) => c.length)) };
});
const rate = new Map();
f.addHook('preHandler', async (req, reply) => {
  if (!req.url.startsWith('/api/') || req.url.startsWith('/api/ingest')) return;
  const raw = req.headers['x-init-data'] || req.query.auth, u = raw && checkInit(raw), r = u && role(u.id);
  if (!u) return reply.code(401).send({ error: 'no access' });
  const readOnly = req.method === 'GET';
  const adminOnlyPath = /^\/api\/(logs|stream|events)\//.test(req.url);
  if ((!readOnly || adminOnlyPath) && !r) return reply.code(403).send({ error: 'admin only' });
  const k = u.id + ':' + Math.floor(Date.now() / 10000), n = (rate.get(k) || 0) + 1; rate.set(k, n); if (rate.size > 500) rate.clear();
  if (n > 60) return reply.code(429).send({ error: 'slow down' }); req.user = u; req.role = r || 'viewer';
});
f.get('/api/meta', req => ({ service: 'GPTWORLD MONITOR NEKO', uptimeSec: Math.floor((Date.now() - startedAt) / 1000), now: new Date().toISOString(), intervalSec: 10, role: req.role }));
f.get('/api/servers', req => ({ role: req.role, servers: SERVERS.map(s => state[s.id] || {
  id: s.id, name: s.name, type: s.type, address: `${s.host}:${s.port}`,
  online: false, status: 'offline', linked: false, latency: null,
  lastSeenAt: seen[s.id] ? new Date(seen[s.id]).toISOString() : null,
  lastSeenAgoSec: seen[s.id] ? Math.max(0, Math.floor((Date.now() - seen[s.id]) / 1000)) : null
}) }));
f.get('/api/logs/:id', req => ({ lines: logs[req.params.id] || [] }));
f.get('/api/player-events', req => ({ events: playerTrail.slice(-300).reverse() }));
f.get('/api/players', req => { const v = SERVERS.find(x => x.type === 'velocity'); return { players: state[v?.id]?.players || [] }; });
f.get('/api/history/:id', req => { const id = req.params.id; if (!find(id)) return { error: 'server' }; return { points: (hist[id] || []).filter(v => Date.now() - v.t <= 3600000).slice(-360), server: state[id] || null }; });
f.get('/api/events/:id', req => { const id = req.params.id; if (!find(id)) return { error: 'server' }; return { lines: (logs[id] || []).slice(-40), server: state[id] || null }; });
f.get('/api/recommend/:id', req => { const id = req.params.id; if (!find(id)) return { error: 'server' }; const d = state[id]; return { tips: d ? advice(d) : ['Нет свежих данных от сервера'] }; });
f.get('/api/stream/:id', (req, reply) => {
  reply.hijack(); const res = reply.raw;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const fn = (id, l) => id === req.params.id && res.write(`data: ${JSON.stringify(l)}\n\n`);
  subs.add(fn); req.raw.on('close', () => subs.delete(fn));
});
f.post('/api/cmd', (req, reply) => { const s = find(req.body.id), c = String(req.body.cmd || ''); if (!s || !c) return { error: 'bad' };
  if (BLOCK.test(c)) return reply.code(403).send({ error: 'blocked' }); audit(req.user.id, `cmd ${s.id} ${c}`); queue(s.id, c); return { ok: true }; });
f.post('/api/say', req => { const text = String(req.body.text || '').slice(0, 200), to = (req.body.ids || []).map(find).filter(s => s && s.type !== 'velocity');
  if (!text || !to.length) return { error: 'bad' }; audit(req.user.id, `say ${to.map(s => s.id)} ${text}`); to.forEach(s => say(s, text)); return { ok: true }; });
/* ---- Панель модерации и приколов (только админ: все POST уже закрыты проверкой Telegram ID в preHandler) ---- */
const NAME = /^[A-Za-z0-9_]{1,16}$/, cleanTxt = (t, n = 60) => String(t || '').replace(/[\u0000-\u001f"\\]/g, ' ').trim().slice(0, n);
const FW = 'execute at %T run summon minecraft:firework_rocket ~ ~1 ~ {LifeTime:20,FireworksItem:{id:"minecraft:firework_rocket",Count:1,tag:{Fireworks:{Flight:1,Explosions:[{Type:1,Colors:[I;16711935,16738740],FadeColors:[I;16777215]}]}}}}';
const FUN = {
  kick: (p, a) => `kick ${p} ${a || 'Кик из панели'}`, ban: (p, a) => `ban ${p} ${a || 'Бан из панели'}`, unban: p => `pardon ${p}`,
  mute: (p, a) => `mute ${p}${a ? ' ' + a : ''}`, unmute: p => `unmute ${p}`, // mute/unmute: Essentials
  heal: p => `effect give ${p} minecraft:instant_health 1 10`, feed: p => `effect give ${p} minecraft:saturation 1 20`,
  lightning: p => `execute at ${p} run summon minecraft:lightning_bolt`, firework: p => FW.replace('%T', p),
  levitate: p => `effect give ${p} minecraft:levitation 8 1`, glow: p => `effect give ${p} minecraft:glowing 60 0`,
  speed: p => `effect give ${p} minecraft:speed 30 3`, slow: p => `effect give ${p} minecraft:slowness 15 3`, blind: p => `effect give ${p} minecraft:blindness 8 0`,
  cake: p => `give ${p} minecraft:cake 1`, kill: p => `kill ${p}`,
  title: (p, a) => `title ${p} title {"text":${JSON.stringify(a || 'Привет! 💗')},"color":"light_purple"}`,
};
const SRV = { day: 'time set day', night: 'time set night', sun: 'weather clear', storm: 'weather thunder', confetti: FW.replace('%T', '@a'), healall: 'effect give @a minecraft:instant_health 1 10', glowall: 'effect give @a minecraft:glowing 30 0' };
const funCommand = (act, p, a) => {
  if (FUN[act]) { if (!NAME.test(String(p))) return null; let arg = cleanTxt(a); if (act === 'mute') arg = /^\d{1,3}[smhd]?$/.test(arg) ? arg : ''; return FUN[act](String(p), arg); }
  return SRV[act] || null;
};
f.post('/api/fun', (req, reply) => { const s = find(req.body.id); if (!s || s.type === 'velocity') return { error: 'bad server' };
  const cmd = funCommand(String(req.body.action || ''), req.body.player, req.body.arg); if (!cmd) return { error: 'bad action/player' };
  if (BLOCK.test(cmd)) return reply.code(403).send({ error: 'blocked' }); audit(req.user.id, `fun ${s.id} ${cmd}`); queue(s.id, cmd); return { ok: true }; });
f.post('/api/power', async req => { const s = find(req.body.id), sig = req.body.signal; if (!s || !['start', 'stop', 'restart'].includes(sig)) return { error: 'bad' };
  audit(req.user.id, `power ${s.id} ${sig}`); try { if (sig === 'restart') restart(s, !!req.body.warn).catch(() => {}); else await power(s, sig); return { ok: true }; } catch (e) { return { error: e.message }; } });

await f.listen({ port: env.PORT || 3000, host: '0.0.0.0' });
const tk = () => tick().catch(() => {}); tk(); setInterval(tk, 10000);
if (PUBLIC && env.BOT_TOKEN) {
  await bot.api.setWebhook(PUBLIC + '/tg', { secret_token: env.WEBHOOK_SECRET });
  await loadBinds(); setInterval(() => fetch(PUBLIC + '/health').catch(() => {}), 600000);
} else { await loadBinds(); bot.start(); }
setTimeout(() => refreshAll().catch(() => {}), 5000); setInterval(() => refreshAll().catch(() => {}), 60000);
