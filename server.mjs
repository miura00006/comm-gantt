import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';

import {
  ROOT, DATA_DIR, PUBLIC_DIR, ensureDataDir, readJson, writeJson
} from './lib/util.mjs';
import { dpapi } from './lib/secrets.mjs';
import * as imap from './lib/imap.mjs';
import * as teams from './lib/teams.mjs';
import * as alinez from './lib/alinez.mjs';
import { composeThreads } from './lib/compose.mjs';
import { buildLedgerXlsx, ledgerItemsForRange } from './lib/ledger-xlsx.mjs';
import { buildLedgerPdf } from './lib/ledger-pdf.mjs';

ensureDataDir();

const CONFIG = readJson(path.join(ROOT, 'config.json'), {});
const PORT = Number(CONFIG.port) || 7010;
const HOST = '127.0.0.1';
const URL_BASE = `http://${HOST}:${PORT}/`;

const DONE_FILE = path.join(DATA_DIR, 'done.json');
const IMAP_CONFIG_FILE = path.join(DATA_DIR, 'imap-config.json');
const IMAP_SECRET_FILE = path.join(DATA_DIR, 'imap-secret.txt');
const ALINEZ_CONFIG_FILE = path.join(DATA_DIR, 'alinez-config.json');
const ALINEZ_SECRET_FILE = path.join(DATA_DIR, 'alinez-secret.txt');
const LEDGER_STATE_FILE = path.join(DATA_DIR, 'ledger-state.json');
const LEDGER_FIELDS_FILE = path.join(DATA_DIR, 'ledger-fields.json');
const MANUAL_ROWS_FILE = path.join(DATA_DIR, 'manual-rows.json');
const HIDDEN_ROWS_FILE = path.join(DATA_DIR, 'hidden-rows.json');

let doneFlags = readJson(DONE_FILE, {});
let ledgerStates = readJson(LEDGER_STATE_FILE, {});
let ledgerFieldOverrides = readJson(LEDGER_FIELDS_FILE, {});
let manualRows = readJson(MANUAL_ROWS_FILE, []);
let hiddenRows = readJson(HIDDEN_ROWS_FILE, {});
let imapPassword = null;
let lastOverview = null;

// セルの手動編集（台帳No・日付・店名など）。手動値を優先する。
const LEDGER_FIELD_NAMES = [
  'ledgerNo', 'firstInAt', 'deadlineAt', 'nyukouAt', 'orikomiAt', 'callback',
  'officeName', 'storeName', 'counterpart', 'contentType', 'paperSize', 'creator', 'other'
];

// 状態の手動ステータス（クリックで巡回する6項目）。Teamsの自動判定より優先する。
const LEDGER_STATES = new Set([
  '新規依頼', '新規送信済み',
  '修正依頼', '修正送信済み',
  '入稿依頼', '入稿送信済み'
]);
const ledgerBaseOf = (s) => String(s || '').replace(/(送信済み|依頼|完了メール送信済み|制作中|完了|中)$/, '') || String(s || '');

// ---------- 起動時の復元 ----------

async function restoreImap() {
  const saved = readJson(IMAP_CONFIG_FILE, null) || CONFIG.imap || null;
  if (!saved || !saved.user) return;
  let pass = null;
  try {
    if (fs.existsSync(IMAP_SECRET_FILE)) {
      const enc = fs.readFileSync(IMAP_SECRET_FILE, 'utf8').trim();
      if (enc) pass = await dpapi('unprotect', enc);
    }
  } catch (e) {
    console.warn('[imap] 保存済みパスワードの復号に失敗しました:', e.message);
  }
  if (!pass) return;
  imapPassword = pass;
  imap.setConfig(saved, pass);
  console.log(`[imap] 設定を復元しました: ${saved.user} @ ${saved.host}`);
}

async function saveImap(cfg, pass) {
  writeJson(IMAP_CONFIG_FILE, { host: cfg.host, port: Number(cfg.port) || 993, user: cfg.user });
  const enc = await dpapi('protect', pass);
  fs.writeFileSync(IMAP_SECRET_FILE, enc, 'utf8');
  imapPassword = pass;
  imap.setConfig(cfg, pass);
}

async function restoreAlinez() {
  const saved = readJson(ALINEZ_CONFIG_FILE, null);
  if (!saved || !saved.id) return;
  let pass = null;
  try {
    if (fs.existsSync(ALINEZ_SECRET_FILE)) {
      const enc = fs.readFileSync(ALINEZ_SECRET_FILE, 'utf8').trim();
      if (enc) pass = await dpapi('unprotect', enc);
    }
  } catch (e) {
    console.warn('[alinez] 保存済みパスワードの復号に失敗しました:', e.message);
  }
  if (!pass) return;
  alinez.setConfig({ id: saved.id }, pass);
  console.log(`[alinez] 設定を復元しました: ${saved.id}`);
}

async function saveAlinez(cfg, pass) {
  writeJson(ALINEZ_CONFIG_FILE, { id: cfg.id });
  const enc = await dpapi('protect', pass);
  fs.writeFileSync(ALINEZ_SECRET_FILE, enc, 'utf8');
  alinez.setConfig({ id: cfg.id }, pass);
}

// ---------- スケジューラ ----------

let syncBusy = false;

async function runImapSync() {
  if (!imap.hasConfig()) return;
  try {
    const r = await imap.syncNow();
    if (r && r.added) console.log(`[imap] +${r.added} 件`);
  } catch (e) {
    console.warn('[imap] 同期エラー:', imap.getStatus().error || e.message);
  }
}

async function runTeamsSync() {
  try {
    await teams.syncTeams();
  } catch (e) {
    console.warn('[teams] 同期エラー:', e.message);
  }
}

async function runMailSync() {
  try {
    await teams.syncMail();
  } catch (e) {
    console.warn('[mail] 同期エラー:', e.message);
  }
}

async function runAlinezSync() {
  if (!alinez.hasConfig()) return;
  try {
    const r = await alinez.syncNow();
    if (r && r.error) console.warn('[alinez] 同期エラー:', r.error);
  } catch (e) {
    console.warn('[alinez] 同期エラー:', e.message);
  }
}

function startSchedules() {
  setInterval(runImapSync, 60_000);
  setInterval(runTeamsSync, 30_000);
  setInterval(runMailSync, 90_000);
  setInterval(runAlinezSync, 5 * 60_000);

  setTimeout(runImapSync, 1_500);
  setTimeout(runAlinezSync, 4_000);
  setTimeout(async () => {
    await runTeamsSync();
    await runMailSync();
  }, 3_000);
}

// ---------- 集計 ----------

const isManualId = (id) => String(id || '').startsWith('manual:');

// 手動で追加した行（メール由来ではない）を台帳スレッドと同じ形にする
function manualRowToThread(m) {
  return {
    id: m.id,
    source: 'manual',
    account: 'manual',
    accountLabel: '',
    title: '',
    counterpart: m.counterpart || '',
    category: '',
    ledgerNo: m.ledgerNo || '',
    ledgerNos: [],
    callback: m.callback || '',
    officeName: m.officeName || '',
    storeName: m.storeName || '',
    contentType: m.contentType || '',
    paperSize: m.paperSize || '',
    creator: m.creator || '',
    other: m.other || '',
    firstInAt: Number(m.firstInAt) || 0,
    deadlineAt: Number(m.deadlineAt) || 0,
    nyukouAt: Number(m.nyukouAt) || 0,
    orikomiAt: Number(m.orikomiAt) || 0,
    events: [],
    lastAt: Number(m.createdAt) || 0,
    lastInAt: 0,
    lastOutAt: 0,
    lastDir: '',
    status: 'manual',
    waitingHours: 0,
    done: false,
    isBulk: false,
    totalIn: 0,
    totalOut: 0,
    unread: false,
    chatId: '',
    webLink: '',
    members: []
  };
}

function buildOverview() {
  const now = Date.now();
  const composed = composeThreads({
    imapEvents: imap.getEvents(),
    graphMailEvents: teams.getMailEvents(),
    teamEvents: teams.getTeamEvents(),
    doneFlags,
    now
  });

  const imapStatus = imap.getStatus();
  const authState = teams.getAuthState();

  // AlineZ connect「制作発注一覧」の行（読み取り専用で取得したキャッシュから）
  const alinezThreads = alinez.getThreads();
  for (const t of alinezThreads) composed.threads.push(t);

  // AlineZ を基本とする（2026-12-17 ユーザー指定）: 同じ案件の Teams/メール行は重複として表示しない。
  // 照合キーは Teams/メール行の「台帳No+拠点名+／+制作内容」＝AlineZ のタイトル（案件コード＋拠点＋／＋種別＋／＋内容）。
  // データ・同期はそのまま保持し、表示だけ AlineZ 行に寄せる。AlineZ に無い案件と手動行は残す。
  const normAlzKey = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const alzTitleKeys = new Set(alinezThreads.map((t) => normAlzKey(t.title)).filter(Boolean));
  if (alzTitleKeys.size) {
    composed.threads = composed.threads.filter((t) => {
      if (t.source === 'alinez' || t.source === 'manual') return true;
      const key = normAlzKey(`${t.ledgerNo || ''}${t.storeName || ''}／${t.contentType || ''}`);
      return !alzTitleKeys.has(key);
    });
  }

  // 削除した行：同じ案件に新しいメールが来るまで非表示（来たら再表示）
  let hiddenChanged = false;
  composed.threads = composed.threads.filter((t) => {
    const h = hiddenRows[t.id];
    if (h == null) return true;
    if (t.lastAt > h) {
      delete hiddenRows[t.id];
      hiddenChanged = true;
      return true;
    }
    return false;
  });
  if (hiddenChanged) writeJson(HIDDEN_ROWS_FILE, hiddenRows);

  // 手動で追加した行（日付が変わってもずっと表示）
  for (const m of manualRows) composed.threads.push(manualRowToThread(m));

  // セルの手動編集値を適用（手動優先。新着メールでも上書きしない）
  for (const t of composed.threads) {
    const ov = ledgerFieldOverrides[t.id];
    if (!ov) continue;
    for (const k of LEDGER_FIELD_NAMES) if (ov[k] !== undefined) t[k] = ov[k];
  }

  // 手動ステータスは「その後にメールのやり取りが無い場合だけ」有効。新着・送信で解除。
  let ledgerChanged = false;
  for (const t of composed.threads) {
    const raw = ledgerStates[t.id];
    if (!raw) continue;
    const st = typeof raw === 'string' ? { v: raw, at: 0 } : raw;
    if (!st.v) { delete ledgerStates[t.id]; ledgerChanged = true; continue; }
    // Teamsは6状態のみ受け付ける（旧ステータスの残骸は掃除）。手動変更は新着が来るまで有効。
    if (t.source === 'teams' && !LEDGER_STATES.has(st.v)) {
      delete ledgerStates[t.id];
      ledgerChanged = true;
      continue;
    }
    const base = ledgerBaseOf(st.v);
    const baseMismatch = t.source !== 'teams' && t.category && base !== ledgerBaseOf(t.category);
    if (t.lastAt > (st.at || 0) || baseMismatch) {
      delete ledgerStates[t.id];
      ledgerChanged = true;
      continue;
    }
    t.category = st.v;
  }
  if (ledgerChanged) writeJson(LEDGER_STATE_FILE, ledgerStates);

  const syncTimes = [
    imapStatus.lastSync,
    teams.teamsSyncState.lastSync,
    teams.mailSyncState.lastSync,
    alinez.getStatus().lastSync
  ].filter(Boolean);

  return {
    now,
    threads: composed.threads,
    stats: composed.stats,
    accounts: composed.accounts,
    sync: {
      lastSync: syncTimes.length ? Math.max(...syncTimes) : null,
      imap: imapStatus,
      graph: {
        connected: authState.connected,
        pending: authState.pending,
        account: authState.account,
        error: authState.error
      },
      teams: { lastSync: teams.teamsSyncState.lastSync, error: teams.teamsSyncState.error, running: teams.teamsSyncState.running },
      mail: { lastSync: teams.mailSyncState.lastSync, error: teams.mailSyncState.error, running: teams.mailSyncState.running },
      alinez: alinez.getStatus()
    }
  };
}

// ---------- ログイン（ID・パスワード） ----------

const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SESSION_COOKIE = 'cg_session';
const SESSION_TTL_MS = 7 * 864e5;
let authCache = { mtimeMs: -1, data: null };

function getAuth() {
  try {
    const st = fs.statSync(AUTH_FILE);
    if (st.mtimeMs !== authCache.mtimeMs) {
      authCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8')) };
    }
  } catch {
    authCache = { mtimeMs: -1, data: null };
  }
  return authCache.data;
}

const sha256buf = (s) => crypto.createHash('sha256').update(String(s)).digest();

function verifyCredentials(id, password) {
  const a = getAuth();
  if (!a || !a.id || !a.salt || !a.hash) return false;
  const idOk = crypto.timingSafeEqual(sha256buf(id), sha256buf(a.id));
  let passOk = false;
  try {
    const got = crypto.scryptSync(String(password), Buffer.from(a.salt, 'hex'), 32);
    const want = Buffer.from(a.hash, 'hex');
    passOk = got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch { passOk = false; }
  return idOk && passOk;
}

function signSession(expS, nonce, secret) {
  return crypto.createHmac('sha256', Buffer.from(secret, 'hex')).update(`${expS}.${nonce}`).digest('base64url');
}

function createSessionToken() {
  const a = getAuth();
  const expS = String(Date.now() + SESSION_TTL_MS);
  const nonce = crypto.randomBytes(12).toString('base64url');
  return `${expS}.${nonce}.${signSession(expS, nonce, a.secret)}`;
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  const a = getAuth();
  if (!a || !a.secret) return false;
  const tok = parseCookies(req)[SESSION_COOKIE];
  if (!tok) return false;
  const parts = tok.split('.');
  if (parts.length !== 3) return false;
  const [expS, nonce, sig] = parts;
  const exp = Number(expS);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const want = Buffer.from(signSession(expS, nonce, a.secret));
  const got = Buffer.from(sig);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function isHttpsReq(req) {
  return String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(req, value, maxAgeSec) {
  const attrs = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isHttpsReq(req)) attrs.push('Secure');
  return attrs.join('; ');
}

const loginFails = new Map(); // ip -> { count, resetAt }
const LOGIN_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_FAILS = 8;

function clientIp(req) {
  return String(
    req.headers['cf-connecting-ip'] ||
    String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress || 'unknown'
  );
}

function loginBlockMinutes(ip) {
  const r = loginFails.get(ip);
  if (!r) return 0;
  if (r.resetAt <= Date.now()) { loginFails.delete(ip); return 0; }
  return r.count >= LOGIN_MAX_FAILS ? Math.max(1, Math.ceil((r.resetAt - Date.now()) / 60_000)) : 0;
}

function readRawBody(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('リクエストが大きすぎます')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sanitizeNext(next) {
  const s = String(next || '');
  if (s.startsWith('/') && !s.startsWith('//') && !s.includes('\\')) return s;
  return '/';
}

function loginPage({ error = '', id = '', next = '/', info = '' } = {}) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>ログイン｜ジョイパック制作台帳</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f2f4f7;
  font-family:"Meiryo UI","Meiryo","Yu Gothic UI",system-ui,sans-serif;font-size:13px;color:#1f1f1f}
.card{width:min(360px,calc(100vw - 32px));background:#fff;border:1px solid #cfd4da;border-radius:8px;
  box-shadow:0 6px 24px rgba(0,0,0,.08);padding:26px 24px 22px}
h1{font-size:16px;margin:0 0 4px;letter-spacing:.02em}
.sub{font-size:11px;color:#6b7280;margin:0 0 18px}
label{display:block;font-size:12px;color:#374151;margin:12px 0 4px}
input[type=text],input[type=password]{width:100%;height:34px;padding:0 10px;font:inherit;font-size:13px;
  border:1px solid #b8bec7;border-radius:4px;background:#fff}
input:focus{outline:2px solid #cfe3ff;border-color:#5b93e0}
button{width:100%;height:36px;margin-top:20px;font:inherit;font-size:13px;font-weight:700;color:#fff;
  background:#1f6fd6;border:0;border-radius:4px;cursor:pointer}
button:hover{filter:brightness(1.07)}
button:disabled{background:#9db4d3;cursor:default}
.err{margin:0 0 12px;padding:8px 10px;background:#fdecec;border:1px solid #f2b8b5;border-radius:4px;color:#a12020;font-size:12px;line-height:1.5}
.info{margin:0 0 12px;padding:8px 10px;background:#eef5ff;border:1px solid #bcd3f5;border-radius:4px;color:#1d4f9a;font-size:12px;line-height:1.5}
.foot{margin-top:16px;font-size:10.5px;color:#9aa0a8;text-align:center}
</style></head>
<body>
<form class="card" method="post" action="/login" autocomplete="on">
  <h1>ジョイパック制作台帳</h1>
  <p class="sub">IDとパスワードを入力してください</p>
  ${error ? `<div class="err">${esc(error)}</div>` : ''}
  ${info ? `<div class="info">${esc(info)}</div>` : ''}
  <label for="loginId">ID</label>
  <input id="loginId" name="id" type="text" value="${esc(id)}" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus>
  <label for="loginPass">パスワード</label>
  <input id="loginPass" name="password" type="password" autocomplete="current-password" required>
  <input type="hidden" name="next" value="${esc(next)}">
  <button type="submit">ログイン</button>
  <div class="foot">関係者専用｜ID・パスワードは外部に共有しないでください</div>
</form>
</body></html>`;
}

async function handleLogin(req, res, url) {
  const a = getAuth();
  const next0 = sanitizeNext(url.searchParams.get('next'));

  if (req.method === 'GET') {
    if (isAuthed(req)) {
      res.writeHead(302, { Location: next0, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (!a) {
      sendHtml(res, 503, loginPage({ error: 'ログインが未設定です。サーバー側で scripts/set-login.mjs を実行してIDとパスワードを登録してください。' }));
      return;
    }
    sendHtml(res, 200, loginPage({ next: next0 }));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'GET, POST', 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let form;
  try {
    form = new URLSearchParams(await readRawBody(req));
  } catch {
    sendHtml(res, 400, loginPage({ error: '入力を受け取れませんでした。', next: next0 }));
    return;
  }
  const id = form.get('id') || '';
  const password = form.get('password') || '';
  const next = sanitizeNext(form.get('next') || next0);

  if (!a) {
    sendHtml(res, 503, loginPage({ error: 'ログインが未設定です。サーバー側で scripts/set-login.mjs を実行してIDとパスワードを登録してください。', id, next }));
    return;
  }

  const ip = clientIp(req);
  const blockedMin = loginBlockMinutes(ip);
  if (blockedMin > 0) {
    sendHtml(res, 429, loginPage({ error: `ログインの失敗が続いたため一時的に制限しています。約${blockedMin}分後にもう一度お試しください。`, id, next }));
    return;
  }

  if (!verifyCredentials(id, password)) {
    const cur = loginFails.get(ip);
    const now = Date.now();
    if (!cur || cur.resetAt <= now) loginFails.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    else cur.count++;
    if (loginFails.size > 500) {
      for (const [k, v] of loginFails) if (v.resetAt <= now) loginFails.delete(k);
    }
    sendHtml(res, 401, loginPage({ error: 'IDまたはパスワードが正しくありません。', id, next }));
    return;
  }

  loginFails.delete(ip);
  res.writeHead(303, {
    Location: next,
    'Set-Cookie': sessionCookie(req, createSessionToken(), Math.floor(SESSION_TTL_MS / 1000)),
    'Cache-Control': 'no-store'
  });
  res.end();
}

// ---------- HTTP ヘルパ ----------

function acceptsGzip(res) {
  return /\bgzip\b/.test(String(res.req?.headers?.['accept-encoding'] || ''));
}

// UI は events を使わないので一覧レスポンスからは省く（約300KB削減）
function publicOverview() {
  const ov = buildOverview();
  return { ...ov, threads: (ov.threads || []).map((t) => { const c = { ...t }; delete c.events; return c; }) };
}

function json(res, statusCode, data) {
  const body = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  if (body.length > 1024 && acceptsGzip(res)) {
    const gz = zlib.gzipSync(body, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    headers['Content-Length'] = gz.length;
    res.writeHead(statusCode, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(statusCode, headers);
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  if (html.length > 1024 && acceptsGzip(res)) {
    const gz = zlib.gzipSync(Buffer.from(html, 'utf8'), { level: 6 });
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      'Vary': 'Accept-Encoding',
      'Content-Length': gz.length
    });
    res.end(gz);
    return;
  }
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

function callbackPage(title, detail, success = false) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const refresh = success ? '<meta http-equiv="refresh" content="1;url=/#settings">' : '';
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${esc(title)}</title>${refresh}
<style>body{background:#0d1117;color:#e6edf3;font-family:"Yu Gothic UI",Meiryo,sans-serif;padding:48px;line-height:1.7}
h1{font-size:20px;margin:0 0 12px}p{color:#9aa4b2;margin:0 0 20px}a{color:#6cb6ff}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(detail)}</p>${success ? '' : '<a href="/#settings">ダッシュボードに戻る</a>'}</body></html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error('リクエストが大きすぎます'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSONの形式が不正です')); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const isText = /^(text\/|application\/json)/.test(type);
    if (isText && data.length > 1024 && acceptsGzip(res)) {
      const gz = zlib.gzipSync(data, { level: 6 });
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Content-Encoding': 'gzip',
        'Vary': 'Accept-Encoding',
        'Content-Length': gz.length
      });
      res.end(gz);
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Length': data.length
    });
    res.end(data);
  });
}

// ---------- API ----------

async function handleApi(req, res, pathname, searchParams) {
  if (req.method === 'GET' && pathname === '/api/overview') {
    lastOverview = publicOverview();
    return json(res, 200, lastOverview);
  }

  // 指定期間（from〜to、両端含む・依頼日 firstInAt 基準）の台帳をExcel / PDFでダウンロード
  if (req.method === 'GET' && (pathname === '/api/ledger-xlsx' || pathname === '/api/ledger-pdf')) {
    const parseDay = (s) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
      if (!m) return null;
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
      return d;
    };
    const dFrom = parseDay(searchParams?.get('from'));
    const dTo = parseDay(searchParams?.get('to'));
    if (!dFrom || !dTo) return json(res, 400, { error: '開始日と終了日を指定してください' });
    if (dFrom.getTime() > dTo.getTime()) return json(res, 400, { error: '開始日は終了日以前にしてください' });
    if (dTo.getTime() - dFrom.getTime() > 366 * 864e5) return json(res, 400, { error: '期間は1年以内で指定してください' });
    const startMs = dFrom.getTime();
    const endMs = new Date(dTo.getFullYear(), dTo.getMonth(), dTo.getDate() + 1).getTime();

    const ov = buildOverview();
    const items = ledgerItemsForRange(ov.threads, startMs, endMs);

    const sameMonth = dFrom.getFullYear() === dTo.getFullYear() && dFrom.getMonth() === dTo.getMonth();
    const lastDay = new Date(dFrom.getFullYear(), dFrom.getMonth() + 1, 0).getDate();
    const ymd = (d) => `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    let fileBase, sheetName;
    if (sameMonth && dFrom.getDate() === 1 && dTo.getDate() === lastDay) {
      fileBase = `ジョイパック${dFrom.getFullYear()}年${dFrom.getMonth() + 1}月台帳`;
      sheetName = `ジョイパック${dFrom.getFullYear()}年${dFrom.getMonth() + 1}月`;
    } else if (sameMonth && dFrom.getTime() === dTo.getTime()) {
      fileBase = `ジョイパック${ymd(dFrom)}台帳`;
      sheetName = `ジョイパック${dFrom.getMonth() + 1}/${dFrom.getDate()}`;
    } else if (sameMonth) {
      fileBase = `ジョイパック${dFrom.getFullYear()}年${dFrom.getMonth() + 1}月${dFrom.getDate()}日〜${dTo.getDate()}日台帳`;
      sheetName = `ジョイパック${dFrom.getMonth() + 1}/${dFrom.getDate()}〜${dTo.getMonth() + 1}/${dTo.getDate()}`;
    } else {
      fileBase = `ジョイパック${ymd(dFrom)}〜${ymd(dTo)}台帳`;
      sheetName = `ジョイパック${dFrom.getMonth() + 1}/${dFrom.getDate()}〜${dTo.getMonth() + 1}/${dTo.getDate()}`;
    }

    if (pathname === '/api/ledger-pdf') {
      const fmtDT = (d) => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      let buf;
      try {
        buf = await buildLedgerPdf(items, {
          title: 'ジョイパック制作台帳',
          period: `${ymd(dFrom)}〜${ymd(dTo)}`,
          printedAt: fmtDT(new Date())
        });
      } catch (e) {
        return json(res, 500, { error: String(e?.message || e) });
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="joypack-ledger.pdf"; filename*=UTF-8''${encodeURIComponent(`${fileBase}.pdf`)}`,
        'Cache-Control': 'no-store',
        'Content-Length': buf.length
      });
      res.end(buf);
      return;
    }

    const buf = buildLedgerXlsx(items, sheetName);
    const fileName = `${fileBase}.xlsx`;
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="joypack-ledger.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Cache-Control': 'no-store',
      'Content-Length': buf.length
    });
    res.end(buf);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/done') {
    const body = await readBody(req);
    const id = String(body.id || '');
    if (!id) return json(res, 400, { error: 'idが必要です' });
    if (body.done) doneFlags[id] = { done: true, at: Date.now() };
    else delete doneFlags[id];
    writeJson(DONE_FILE, doneFlags);
    return json(res, 200, { ok: true, doneFlags });
  }

  if (req.method === 'GET' && pathname === '/api/settings') {
    const saved = readJson(IMAP_CONFIG_FILE, null) || CONFIG.imap || {};
    const st = imap.getStatus();
    return json(res, 200, {
      imap: {
        host: saved.host || 'miura006.sakura.ne.jp',
        port: Number(saved.port) || 993,
        user: saved.user || '',
        configured: st.configured,
        connected: st.connected,
        lastSync: st.lastSync,
        error: st.error
      },
      graph: {
        clientId: teams.getAuthState().clientId,
        connected: teams.getAuthState().connected,
        account: teams.getAuthState().account,
        error: teams.getAuthState().error
      },
      alinez: (() => {
        const st = alinez.getStatus();
        return {
          id: st.id,
          configured: st.configured,
          running: st.running,
          lastSync: st.lastSync,
          error: st.error,
          total: st.total,
          listed: alinez.getThreads().length
        };
      })()
    });
  }

  if (req.method === 'POST' && pathname === '/api/alinez') {
    const body = await readBody(req);
    const id = String(body.id || '').trim();
    let pass = typeof body.password === 'string' ? body.password : '';
    if (!id) return json(res, 400, { error: 'ログインIDを入力してください' });
    if (!pass) {
      const cur = alinez.getStatus();
      if (cur.configured && cur.id === id) {
        // 保存済みパスワードをそのまま使う（IDも同じ場合）
        const enc = fs.existsSync(ALINEZ_SECRET_FILE) ? fs.readFileSync(ALINEZ_SECRET_FILE, 'utf8').trim() : '';
        try { pass = enc ? await dpapi('unprotect', enc) : ''; } catch { pass = ''; }
      }
      if (!pass) return json(res, 400, { error: 'パスワードを入力してください' });
    }
    try {
      const r = await alinez.verifyLogin(id, pass);
      await saveAlinez({ id }, pass);
      runAlinezSync();
      return json(res, 200, { ok: true, total: r.total });
    } catch (e) {
      return json(res, 400, { error: String(e?.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/alinez/disconnect') {
    try {
      fs.rmSync(ALINEZ_SECRET_FILE, { force: true });
      fs.rmSync(ALINEZ_CONFIG_FILE, { force: true });
      alinez.clearConfig();
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/imap') {
    const body = await readBody(req);
    const host = String(body.host || '').trim();
    const port = Number(body.port) || 993;
    const user = String(body.user || '').trim();
    let pass = typeof body.password === 'string' ? body.password : '';
    if (!host || !user) return json(res, 400, { error: 'ホスト名とメールアドレスを入力してください' });
    if (!pass) {
      if (imapPassword && imap.getStatus().account === user) pass = imapPassword;
      else return json(res, 400, { error: 'パスワードを入力してください' });
    }

    const cfg = { host, port, user, secure: true };
    try {
      const mailboxes = await imap.testConnection(cfg, pass);
      await saveImap(cfg, pass);
      runImapSync();
      return json(res, 200, { ok: true, mailboxes });
    } catch (e) {
      const msg = String(e?.message || e);
      const detail = String(e?.responseText || e?.serverResponseCode || '');
      const combo = `${msg} ${detail}`;
      try {
        fs.appendFileSync(
          path.join(DATA_DIR, 'imap-error.log'),
          `${new Date().toISOString()}\n${combo}\n${e?.stack || ''}\n\n`
        );
      } catch {}
      let friendly = msg;
      if (/AUTHENTICATIONFAILED|authentication failed|invalid credentials|LOGIN failed/i.test(combo)) {
        friendly = 'ログインできませんでした。メールアドレスとパスワードを確認してください（さくらのコントロールパネルで IMAP が有効かも確認）。';
      } else if (/ENOTFOUND|getaddrinfo|ECONNREFUSED|ETIMEDOUT/i.test(combo)) {
        friendly = 'サーバーに接続できません。ホスト名とポートを確認してください。';
      } else if (/certificate|self.signed/i.test(combo)) {
        friendly = 'サーバー証明書の検証に失敗しました。';
      } else if (detail) {
        friendly = `${msg}（${detail.slice(0, 160)}）`;
      }
      return json(res, 400, { error: friendly });
    }
  }

  if (req.method === 'POST' && pathname === '/api/imap/disconnect') {
    try {
      fs.rmSync(IMAP_SECRET_FILE, { force: true });
      writeJson(IMAP_CONFIG_FILE, { host: '', port: 993, user: '' });
      imap.setConfig(null, null);
      imapPassword = null;
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/auth/start') {
    try {
      const { url: authUrl } = await teams.beginBrowserAuth();
      return json(res, 200, { ok: true, url: authUrl, state: teams.getAuthState() });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e), state: teams.getAuthState() });
    }
  }

  if (req.method === 'GET' && pathname === '/api/auth/status') {
    const st = teams.getAuthState();
    if (st.connected && !teams.teamsSyncState.lastSync && !teams.teamsSyncState.running) {
      runTeamsSync();
      runMailSync();
    }
    return json(res, 200, {
      ...st,
      teams: teams.teamsSyncState,
      mail: teams.mailSyncState
    });
  }

  if (req.method === 'POST' && pathname === '/api/ledger-state') {
    try {
      const body = await readBody(req);
      const id = String(body.id || '');
      const value = body.value == null ? '' : String(body.value);
      if (!id) return json(res, 400, { error: 'idが必要です' });
      if (value && !LEDGER_STATES.has(value)) return json(res, 400, { error: '不正な状態です' });
      if (value) ledgerStates[id] = { v: value, at: Date.now() };
      else delete ledgerStates[id];
      writeJson(LEDGER_STATE_FILE, ledgerStates);
      return json(res, 200, { ok: true, id, value });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/ledger-field') {
    try {
      const body = await readBody(req);
      const id = String(body.id || '');
      const field = String(body.field || '');
      if (!id) return json(res, 400, { error: 'idが必要です' });
      if (!LEDGER_FIELD_NAMES.includes(field)) return json(res, 400, { error: '不正な項目です' });
      const isDateField = field === 'firstInAt' || field === 'deadlineAt' || field === 'nyukouAt' || field === 'orikomiAt';
      const isEmpty = body.value === '' || body.value == null;

      // 手動で追加した行は manual-rows.json の値を直接書き換える
      if (isManualId(id)) {
        const row = manualRows.find((m) => m.id === id);
        if (!row) return json(res, 404, { error: '行が見つかりません' });
        if (isDateField) {
          const value = isEmpty ? 0 : Number(body.value);
          if (!Number.isFinite(value) || value < 0) return json(res, 400, { error: '日付が不正です' });
          row[field] = value;
        } else {
          row[field] = isEmpty ? '' : String(body.value).slice(0, 200);
        }
        writeJson(MANUAL_ROWS_FILE, manualRows);
        return json(res, 200, { ok: true, id, field });
      }

      if (isEmpty) {
        const ov = ledgerFieldOverrides[id];
        if (ov) {
          delete ov[field];
          if (!Object.keys(ov).length) delete ledgerFieldOverrides[id];
        }
      } else {
        let value;
        if (isDateField) {
          value = Number(body.value);
          if (!Number.isFinite(value) || value < 0) return json(res, 400, { error: '日付が不正です' });
        } else {
          value = String(body.value).slice(0, 200);
        }
        (ledgerFieldOverrides[id] ||= {})[field] = value;
      }
      writeJson(LEDGER_FIELDS_FILE, ledgerFieldOverrides);
      return json(res, 200, { ok: true, id, field });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/ledger-row-add') {
    const now = Date.now();
    const row = {
      id: `manual:${now}-${Math.random().toString(36).slice(2, 7)}`,
      createdAt: now,
      ledgerNo: '',
      firstInAt: 0,
      deadlineAt: 0,
      nyukouAt: 0,
      orikomiAt: 0,
      callback: '',
      officeName: '',
      storeName: '',
      counterpart: '',
      contentType: '',
      paperSize: '',
      creator: '',
      other: ''
    };
    manualRows.push(row);
    writeJson(MANUAL_ROWS_FILE, manualRows);
    return json(res, 200, { ok: true, id: row.id });
  }

  if (req.method === 'POST' && pathname === '/api/ledger-row-delete') {
    try {
      const body = await readBody(req);
      const id = String(body.id || '');
      if (!id) return json(res, 400, { error: 'idが必要です' });
      if (isManualId(id)) {
        const i = manualRows.findIndex((m) => m.id === id);
        if (i < 0) return json(res, 404, { error: '行が見つかりません' });
        manualRows.splice(i, 1);
        writeJson(MANUAL_ROWS_FILE, manualRows);
        if (ledgerStates[id]) {
          delete ledgerStates[id];
          writeJson(LEDGER_STATE_FILE, ledgerStates);
        }
      } else {
        // メール由来の行は、新しいメールが来るまで非表示にする
        hiddenRows[id] = Date.now();
        writeJson(HIDDEN_ROWS_FILE, hiddenRows);
      }
      return json(res, 200, { ok: true, id });
    } catch (e) {
      return json(res, 400, { error: String(e.message || e) });
    }
  }

  if (req.method === 'POST' && pathname === '/api/sync') {
    const results = {};
    await Promise.allSettled([
      runImapSync().then(() => { results.imap = imap.getStatus(); }),
      runTeamsSync().then(() => { results.teams = teams.teamsSyncState; }),
      runMailSync().then(() => { results.mail = teams.mailSyncState; }),
      runAlinezSync().then(() => { results.alinez = alinez.getStatus(); })
    ]);
    return json(res, 200, { ok: true, results, overview: publicOverview() });
  }

  return json(res, 404, { error: 'APIが見つかりません' });
}

// ---------- サーバ ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, URL_BASE);
  try {
    if (url.pathname === '/login') {
      await handleLogin(req, res, url);
      return;
    }
    if (url.pathname === '/logout') {
      res.writeHead(303, {
        Location: '/login',
        'Set-Cookie': sessionCookie(req, '', 0),
        'Cache-Control': 'no-store'
      });
      res.end();
      return;
    }
    if (!isAuthed(req)) {
      if (url.pathname.startsWith('/api/')) {
        json(res, 401, { error: 'ログインが必要です' });
        return;
      }
      const next = url.pathname + (url.search || '');
      res.writeHead(302, {
        Location: `/login?next=${encodeURIComponent(next)}`,
        'Cache-Control': 'no-store'
      });
      res.end();
      return;
    }
    if (url.pathname === '/auth/start') {
      try {
        const { url: authUrl } = await teams.beginBrowserAuth();
        res.writeHead(302, { Location: authUrl, 'Cache-Control': 'no-store' });
        res.end();
      } catch (e) {
        sendHtml(res, 500, callbackPage('サインインを開始できませんでした', String(e.message || e)));
      }
      return;
    }
    if (url.pathname === '/auth/callback') {
      const code = url.searchParams.get('code') || '';
      const stateParam = url.searchParams.get('state') || '';
      const denied = url.searchParams.get('error_description') || url.searchParams.get('error') || '';
      if (!code) {
        sendHtml(res, 400, callbackPage('サインインが中断されました', denied || '認可コードを受け取れませんでした。'));
        return;
      }
      try {
        const account = await teams.completeBrowserAuth({ code, state: stateParam });
        sendHtml(res, 200, callbackPage(
          'サインインが完了しました',
          `${account?.name || ''}（${account?.username || ''}）で接続しました。ダッシュボードに戻ります…`,
          true
        ));
        runTeamsSync();
        runMailSync();
      } catch (e) {
        sendHtml(res, 400, callbackPage('サインインに失敗しました', String(e.message || e)));
      }
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url.pathname, url.searchParams);
      return;
    }
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
    else res.end();
  }
});

function openBrowser() {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', URL_BASE], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else {
    console.log(`ブラウザで ${URL_BASE} を開いてください`);
  }
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`ポート ${PORT} は既に使用中です。既に起動しているダッシュボードを開きます。`);
    openBrowser();
    process.exit(0);
  }
  console.error('サーバ起動エラー:', e);
  process.exit(1);
});

await restoreImap();
await restoreAlinez();
await teams.initTeams();

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  comm-gantt ダッシュボード');
  console.log(`  ${URL_BASE}`);
  console.log('');
  console.log(`  IMAP : ${imap.getStatus().configured ? imap.getStatus().account : '未設定（画面の設定から登録）'}`);
  console.log(`  Teams: ${teams.getAuthState().connected ? (teams.getAuthState().account?.name || '接続済み') : '未接続（画面の「Teams接続」から）'}`);
  console.log(`  AlineZ connect: ${alinez.getStatus().configured ? alinez.getStatus().id : '未設定（画面の設定から登録）'}`);
  console.log('');
  startSchedules();
  if (process.argv.includes('--open')) openBrowser();
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n終了します...');
  try { imap.disconnect(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
