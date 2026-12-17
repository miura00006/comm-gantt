import path from 'node:path';
import { DATA_DIR, readJson, writeJson, sha1, sleep } from './util.mjs';
import { categoryOf } from './compose.mjs';

// AlineZ connect（connect.alinez.net）の「制作発注一覧」を読み取り専用で取得する。
// ログインは POST /www/index.php（login_id / login_password / do=login）→ セッションCookie。
// 一覧はサーバー描画の <table>（thead: 発注番号/既読/状態/本社担当者/制作会社作業日/入稿期限日/店舗名/タイトル/カテゴリー）。
// サイト側への書き込み・状態変更は一切行わない。

const BASE = 'https://connect.alinez.net';
const LOGIN_URL = `${BASE}/www/index.php`;
const ORDERS_FILE = path.join(DATA_DIR, 'alinez-orders.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 一覧の検索フォーム（#control）の初期選択と同じ進行中ステータス（納品済み・完了は既定で非表示）
const ALL_STATUS = ['12521', '12522', '13229', '12523', '13171', '12524'];
const MAX_PAGES = 30;

export const alinezSyncState = { lastSync: null, error: null, running: false, total: 0, listed: 0 };

let config = null;   // { id }
let password = null;
let cookies = new Map();
let store = readJson(ORDERS_FILE, { fetchedAt: 0, total: 0, orders: [] });

export function hasConfig() {
  return Boolean(config && config.id && password);
}

export function setConfig(cfg, pass) {
  config = cfg && cfg.id ? { id: String(cfg.id) } : null;
  if (pass != null) password = String(pass);
  cookies = new Map();
}

export function clearConfig() {
  config = null;
  password = null;
  cookies = new Map();
  store = { fetchedAt: 0, total: 0, orders: [] };
}

export function getOrders() {
  return Array.isArray(store.orders) ? store.orders : [];
}

export function getStatus() {
  return {
    ...alinezSyncState,
    configured: hasConfig(),
    id: config?.id || '',
    fetchedAt: store.fetchedAt || 0
  };
}

/* ---------- HTTP ---------- */

function absorbCookies(res) {
  const headers = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const sc of headers) {
    const first = String(sc).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!value || /max-age=0\b/i.test(sc)) cookies.delete(name);
    else cookies.set(name, value);
  }
}

function cookieHeader() {
  return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
}

function isLoginPage(html) {
  return /name="login_id"/.test(html) && /name="login_password"/.test(html);
}

async function postLogin() {
  cookies.clear();
  const body = new URLSearchParams({
    login_id: config.id,
    login_password: password,
    rememberme: '1',
    request_uri: '/www/index.php?disp=OrderList',
    ac: '1',
    manage_id: '',
    do: 'login'
  });
  const res = await fetch(LOGIN_URL, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en;q=0.8',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Origin': BASE,
      'Referer': LOGIN_URL
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30000)
  });
  absorbCookies(res);
  const html = await res.text();
  if (isLoginPage(html) || !cookies.size) {
    throw new Error('AlineZ connect にログインできませんでした（ID・パスワードを確認してください）');
  }
  return html;
}

function listUrl(page, preParam) {
  const q = new URLSearchParams();
  q.set('disp', 'OrderList');
  q.set('exec', '');
  q.set('page', String(page));
  q.set('sort', '');
  if (preParam) q.set('pre_param', preParam);
  q.set('search_freeword', '');
  q.set('search_time_range_type', 'order_deadline');
  q.set('search_time_range_from', '');
  q.set('search_time_range_to', '');
  for (const s of ALL_STATUS) q.append('search_status[]', s);
  return `${LOGIN_URL}?${q.toString()}`;
}

async function getList(page, preParam) {
  const res = await fetch(listUrl(page, preParam), {
    method: 'GET',
    redirect: 'manual',
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en;q=0.8',
      'Referer': `${BASE}/www/index.php?disp=OrderList`,
      ...(cookies.size ? { Cookie: cookieHeader() } : {})
    },
    signal: AbortSignal.timeout(30000)
  });
  absorbCookies(res);
  if (res.status >= 300 && res.status < 400) {
    // リダイレクト（ログイン画面など）は追わず、ログイン切れとして扱う
    return '';
  }
  return res.text();
}

/* ---------- HTML 解析 ---------- */

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; }
    })
    .replace(/&#(\d+);/g, (m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ' '; }
    });
}

function cleanText(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function cellValue(tdHtml) {
  const sel = tdHtml.match(/<select\b[\s\S]*?<\/select>/i);
  if (sel) {
    const opts = [...sel[0].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)];
    const chosen = opts.find((m) => /\bselected\b/i.test(m[1]));
    return chosen ? cleanText(chosen[2]) : '';
  }
  let text = cleanText(tdHtml);
  if (!text) {
    const inp = tdHtml.match(/<input\b[^>]*\bvalue="([^"]*)"/i);
    if (inp) text = decodeEntities(inp[1]).trim();
  }
  if (!text) {
    const alt = tdHtml.match(/\balt="([^"]*)"/i) || tdHtml.match(/\btitle="([^"]*)"/i);
    if (alt) text = decodeEntities(alt[1]).trim();
  }
  return text;
}

export function parseOrderList(html) {
  const s = String(html || '');
  const totalM = s.match(/対象件数：\s*<span[^>]*>\s*([\d,]+)\s*<\/span>\s*件/);
  const total = totalM ? Number(totalM[1].replace(/,/g, '')) : null;
  const tables = s.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  const table = tables.find((t) => /発注番号/.test(cleanText(t)) && /<tbody/i.test(t)) || '';
  const rows = [];
  let headers = [];
  if (table) {
    const thead = (table.match(/<thead\b[\s\S]*?<\/thead>/i) || [''])[0];
    headers = [...thead.matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)]
      .map((m) => cleanText(m[1]).replace(/[▼▲]/g, '').trim());
    const tbody = (table.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i) || [])[1] || '';
    const trs = tbody.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    const find = (re) => headers.findIndex((h) => re.test(h));
    const idx = {
      orderNo: find(/発注番号/), read: find(/既読/), status: find(/状態/), charge: find(/本社担当者/),
      workDate: find(/制作会社作業日/), deadline: find(/入稿期限日/), hall: find(/店舗名/),
      title: find(/タイトル/), category: find(/カテゴリー/)
    };
    const pos = { orderNo: 0, read: 1, status: 2, charge: 3, workDate: 4, deadline: 5, hall: 6, title: 7, category: 8 };
    for (const tr of trs) {
      const tds = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
      if (tds.length < 5) continue;
      const cell = (key) => {
        const i = idx[key] >= 0 ? idx[key] : pos[key];
        return i < tds.length ? cellValue(tds[i]) : '';
      };
      const orderNo = cell('orderNo');
      const title = cell('title');
      const hall = cell('hall');
      if (!orderNo && !title && !hall) continue;
      // 行ID（発注ID）: 状態セレクト等の data-id を優先
      const dataId = (tr.match(/\bdata-id="(\d+)"/) || [])[1];
      const hrefRaw = (tr.match(/href="([^"]*(?:OrderPreview|Preview)[^"]*)"/i) || tr.match(/href="([^"]+[?&](?:id|imgman_id)=\d+[^"]*)"/i) || [])[1] || '';
      const hrefId = (hrefRaw.match(/[?&](?:id|imgman_id)=(\d+)/) || [])[1];
      const href = decodeEntities(hrefRaw);
      const id = dataId || hrefId || sha1(`${orderNo}|${hall}|${title}`).slice(0, 12);
      rows.push({
        id,
        orderNo,
        read: cell('read'),
        status: cell('status'),
        charge: cell('charge'),
        workDate: cell('workDate'),
        deadline: cell('deadline'),
        hall,
        title,
        category: cell('category'),
        href
      });
    }
  }
  return { total, headers, rows };
}

/* ---------- 同期 ---------- */

function contentKey(o) {
  return JSON.stringify([
    o.orderNo, o.read, o.status, o.charge, o.workDate, o.deadline, o.hall, o.title, o.category, o.href || ''
  ]);
}

function mergeOrders(prev, rows, now) {
  const prevMap = new Map((prev || []).map((o) => [o.id, o]));
  return rows.map((r) => {
    const old = prevMap.get(r.id);
    if (!old) return { ...r, registeredAt: 0, detailDeadline: 0, firstSeenAt: now, changedAt: now };
    const changed = contentKey(old) !== contentKey(r);
    return {
      ...r,
      registeredAt: old.registeredAt || 0,
      detailDeadline: old.detailDeadline || 0,
      firstSeenAt: old.firstSeenAt || now,
      changedAt: changed ? now : (old.changedAt || now)
    };
  });
}

async function fetchAllPages() {
  const rows = [];
  const seen = new Set();
  let total = null;
  let preParam = '';
  for (let page = 1; page <= MAX_PAGES; page++) {
    let html = await getList(page, preParam);
    if (!html || isLoginPage(html)) {
      await postLogin();
      html = await getList(page, preParam);
    }
    if (!html || isLoginPage(html)) throw new Error('AlineZ connect のログイン状態を維持できませんでした');
    if (page === 1) {
      preParam = (html.match(/name="pre_param"\s+value="([^"]*)"/) || [])[1] || '';
    }
    const parsed = parseOrderList(html);
    if (page === 1 && parsed.total != null) total = parsed.total;
    if (!parsed.rows.length) break;
    let added = 0;
    for (const r of parsed.rows) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rows.push(r);
      added++;
    }
    if (!added) break; // 同じページが返り続ける（ページ送りが効かない）場合は止める
    if (total == null || rows.length >= total) break;
    await sleep(300);
  }
  return { total: total == null ? rows.length : total, rows };
}

/* ---------- 発注詳細（OrderPreview）: 依頼日・入稿期限 ---------- */

function parseJpDateTime(s) {
  const m = String(s || '').match(/(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(y, mo - 1, d, Number(m[4]), Number(m[5]), Number(m[6] || 0));
  if (dt.getMonth() !== mo - 1 || dt.getDate() !== d) return 0;
  return dt.getTime();
}

// 発注詳細ページのプロパティ等から 登録日時（＝依頼日）と 納品期限（＝入稿期限）を読む
export function parseOrderDetail(html) {
  const s = String(html || '');
  const reg = s.match(/登録日時[：:]\s*(?:&nbsp;|\s)*(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const dl = s.match(/納品期限[：:]\s*(?:&nbsp;|\s)*([0-9]{2,4}[\/\-][0-9]{1,2}[\/\-][0-9]{1,2})/);
  return {
    registeredAt: reg ? parseJpDateTime(reg[0]) : 0,
    deadlineAt: dl ? parseJpDate(dl[1]) : 0
  };
}

async function fetchDetailHtml(id) {
  const url = `${LOGIN_URL}?disp=OrderPreview&id=${encodeURIComponent(id)}`;
  const headers = () => ({
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ja,en;q=0.8',
    'Referer': `${BASE}/www/index.php?disp=OrderList`,
    ...(cookies.size ? { Cookie: cookieHeader() } : {})
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await postLogin();
    const res = await fetch(url, { method: 'GET', redirect: 'manual', headers: headers(), signal: AbortSignal.timeout(30000) });
    absorbCookies(res);
    if (res.status >= 300 && res.status < 400) continue; // ログイン切れ → 再ログイン
    const html = await res.text();
    if (!html || isLoginPage(html)) continue;
    return parseOrderDetail(html);
  }
  return null;
}

// ログイン確認のみ（保存前の検証用。モジュールの現在設定は元に戻す）
export async function verifyLogin(id, pass) {
  const saved = { config, password, cookies };
  try {
    config = { id: String(id) };
    password = String(pass);
    cookies = new Map();
    const html = await postLogin();
    const parsed = parseOrderList(html);
    return { total: parsed.total ?? parsed.rows.length };
  } finally {
    config = saved.config;
    password = saved.password;
    cookies = saved.cookies;
  }
}

export async function syncNow() {
  if (!hasConfig()) return { skipped: true };
  if (alinezSyncState.running) return { skipped: true };
  alinezSyncState.running = true;
  try {
    if (!cookies.size) await postLogin();
    const result = await fetchAllPages();
    const now = Date.now();
    const orders = mergeOrders(store.orders, result.rows, now);
    // 依頼日（登録日時）は発注詳細にしか無いので、未取得の行だけ詳細を読んでキャッシュする。
    // 一度取れたら終わりの情報なので、新規発注の初回だけ取得（失敗時は次回同期で再試行）。
    let detailFails = 0;
    for (const o of orders) {
      if (o.registeredAt || /ボツ/.test(String(o.status || ''))) continue;
      try {
        const det = await fetchDetailHtml(o.id);
        if (det) {
          detailFails = 0;
          if (det.registeredAt) o.registeredAt = det.registeredAt;
          if (det.deadlineAt && !parseJpDate(o.deadline)) o.detailDeadline = det.deadlineAt;
        } else if (++detailFails >= 3) {
          break; // ログイン切れ等が続くときは次回同期に回す
        }
      } catch {
        if (++detailFails >= 3) break;
      }
      await sleep(150);
    }
    store = { fetchedAt: now, total: result.total, orders };
    writeJson(ORDERS_FILE, store);
    alinezSyncState.lastSync = now;
    alinezSyncState.error = null;
    alinezSyncState.total = result.total;
    alinezSyncState.listed = result.rows.length;
    return { total: result.total, listed: result.rows.length };
  } catch (e) {
    alinezSyncState.error = String(e?.message || e);
    return { error: alinezSyncState.error };
  } finally {
    alinezSyncState.running = false;
  }
}

/* ---------- 台帳行への変換 ---------- */

function parseJpDate(s) {
  const t = String(s || '').trim();
  if (!t) return 0;
  let y, mo, d, m;
  if ((m = t.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) {
    y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]);
  } else if ((m = t.match(/^(\d{2})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/))) {
    y = 2000 + Number(m[1]); mo = Number(m[2]); d = Number(m[3]); // 26/12/22 形式
  } else if ((m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})/))) {
    y = new Date().getFullYear(); mo = Number(m[1]); d = Number(m[2]);
  } else return 0;
  const dt = new Date(y, mo - 1, d);
  if (dt.getMonth() !== mo - 1 || dt.getDate() !== d) return 0;
  return dt.getTime();
}

function absHref(href) {
  if (!href) return '';
  if (/^https?:\/\//i.test(href)) return href;
  const cleaned = href.replace(/^\.\//, '');
  return cleaned.startsWith('/') ? `${BASE}${cleaned}` : `${BASE}/www/${cleaned}`;
}

// AlineZ の状態（本社側の呼び方）をこちら（サクラセッケイ）目線の6状態へ言い換える。
//   発注(本社⇒業者) = 本社から発注が来た → 「…依頼」
//   確認中(本社) など = こちらから出して本社で進行中 → 「…送信済み」
// 新規/修正/入稿の別はタイトル・カテゴリーの語から判定（判定できないものは新規扱い）。
export function ownStatusOf(o) {
  const raw = String(o.status || '');
  const text = `${o.title || ''} ${o.category || ''}`;
  const c = categoryOf(text);
  const isFix = c === '修正' || /リサイズ/.test(text);
  const base = isFix ? '修正' : (c === '入稿' || c === '校了') ? '入稿' : '新規';
  if (/発注/.test(raw) || /依頼\(店舗/.test(raw)) return `${base}依頼`;
  if (/確認中|未着手|制作中|納品済み|完了|入稿/.test(raw)) return `${base}送信済み`;
  return raw;
}

// 1件の発注を台帳スレッドと同じ形へ（source='alinez'）
export function orderToThread(o) {
  const deadlineAt = parseJpDate(o.deadline) || Number(o.detailDeadline) || 0;
  return {
    id: `alz:${o.id}`,
    source: 'alinez',
    account: 'alinez',
    accountLabel: 'AlineZ connect',
    title: o.title || o.orderNo || '',
    counterpart: o.charge || '',
    category: ownStatusOf(o),
    alinezStatus: o.status || '',
    ledgerNo: o.orderNo || '',
    ledgerNos: [],
    callback: '',
    officeName: '',
    storeName: o.hall || '',
    contentType: [o.category, o.title].filter(Boolean).join('／'),
    paperSize: '',
    creator: '',
    other: '', // その他列は自動入力しない（2026-12-17 ユーザー指定）
    firstInAt: Number(o.registeredAt) || 0, // 依頼日 = 発注詳細の登録日時
    deadlineAt,
    nyukouAt: 0,
    orikomiAt: 0,
    events: [],
    lastAt: Number(o.changedAt) || 0,
    lastInAt: 0,
    lastOutAt: 0,
    lastDir: '',
    status: 'alinez',
    waitingHours: 0,
    done: false,
    isBulk: false,
    totalIn: 0,
    totalOut: 0,
    unread: false,
    chatId: '',
    chatName: '',
    dueAt: deadlineAt,
    workType: '',
    webLink: absHref(o.href),
    members: [],
    alinezId: o.id
  };
}

export function getThreads() {
  // ボツ(使用不可)は台帳に表示しない（2026-12-17 ユーザー指定）
  return getOrders().filter((o) => !/ボツ/.test(String(o.status || ''))).map((o) => orderToThread(o));
}
