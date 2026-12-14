import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  ROOT, DATA_DIR, PUBLIC_DIR, ensureDataDir, readJson, writeJson
} from './lib/util.mjs';
import { dpapi } from './lib/secrets.mjs';
import * as imap from './lib/imap.mjs';
import * as teams from './lib/teams.mjs';
import { composeThreads } from './lib/compose.mjs';

ensureDataDir();

const CONFIG = readJson(path.join(ROOT, 'config.json'), {});
const PORT = Number(CONFIG.port) || 7010;
const HOST = '127.0.0.1';
const URL_BASE = `http://${HOST}:${PORT}/`;

const DONE_FILE = path.join(DATA_DIR, 'done.json');
const IMAP_CONFIG_FILE = path.join(DATA_DIR, 'imap-config.json');
const IMAP_SECRET_FILE = path.join(DATA_DIR, 'imap-secret.txt');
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
  'ledgerNo', 'firstInAt', 'nyukouAt', 'orikomiAt', 'callback',
  'officeName', 'storeName', 'counterpart', 'contentType', 'paperSize', 'creator'
];

// 種類の手動ステータス（クリックで巡回）。メールの自動判定より優先する。
const LEDGER_STATES = new Set([
  '新規', '新規制作中', '新規完了', '新規完了メール送信済み',
  '修正', '修正制作中', '修正完了', '修正完了メール送信済み',
  '入稿', '入稿中', '入稿完了', '入稿完了メール送信済み',
  '校了', 'その他'
]);
const ledgerBaseOf = (s) => String(s || '').replace(/(完了メール送信済み|制作中|完了|中)$/, '') || String(s || '');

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

function startSchedules() {
  setInterval(runImapSync, 60_000);
  setInterval(runTeamsSync, 30_000);
  setInterval(runMailSync, 90_000);

  setTimeout(runImapSync, 1_500);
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
    firstInAt: Number(m.firstInAt) || 0,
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
    const base = ledgerBaseOf(st.v);
    if (t.lastAt > (st.at || 0) || (t.category && base !== ledgerBaseOf(t.category))) {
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
    teams.mailSyncState.lastSync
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
      mail: { lastSync: teams.mailSyncState.lastSync, error: teams.mailSyncState.error, running: teams.mailSyncState.running }
    }
  };
}

// ---------- HTTP ヘルパ ----------

function json(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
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
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    res.end(data);
  });
}

// ---------- API ----------

async function handleApi(req, res, pathname) {
  if (req.method === 'GET' && pathname === '/api/overview') {
    lastOverview = buildOverview();
    return json(res, 200, lastOverview);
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
      }
    });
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
      const isDateField = field === 'firstInAt' || field === 'nyukouAt' || field === 'orikomiAt';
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
      nyukouAt: 0,
      orikomiAt: 0,
      callback: '',
      officeName: '',
      storeName: '',
      counterpart: '',
      contentType: '',
      paperSize: '',
      creator: ''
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
      runMailSync().then(() => { results.mail = teams.mailSyncState; })
    ]);
    return json(res, 200, { ok: true, results, overview: buildOverview() });
  }

  return json(res, 404, { error: 'APIが見つかりません' });
}

// ---------- サーバ ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, URL_BASE);
  try {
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
      await handleApi(req, res, url.pathname);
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
await teams.initTeams();

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  comm-gantt ダッシュボード');
  console.log(`  ${URL_BASE}`);
  console.log('');
  console.log(`  IMAP : ${imap.getStatus().configured ? imap.getStatus().account : '未設定（画面の設定から登録）'}`);
  console.log(`  Teams: ${teams.getAuthState().connected ? (teams.getAuthState().account?.name || '接続済み') : '未接続（画面の「Teams接続」から）'}`);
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
