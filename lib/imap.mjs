import path from 'node:path';
import { ImapFlow } from 'imapflow';
import {
  DATA_DIR, ensureDataDir, readJson, writeJson, pruneByTime,
  classifyBulk, stripHtml, chunk
} from './util.mjs';
import { decodeBytes, parseOrikomiDate } from './orikomi.mjs';

const EVENTS_FILE = path.join(DATA_DIR, 'imap-events.json');
const SEEN_FILE = path.join(DATA_DIR, 'imap-seen.json');

ensureDataDir();

let client = null;
let config = null;
let password = null;
let seen = readJson(SEEN_FILE, {});
let events = readJson(EVENTS_FILE, []);
let syncing = null;
let boxes = { inbox: 'INBOX', sent: null };

const status = {
  configured: false,
  connected: false,
  lastSync: null,
  error: null,
  account: null
};

export function getStatus() {
  return { ...status, account: config?.user || null };
}

export function getEvents() {
  return events;
}

export function hasConfig() {
  return Boolean(config && password);
}

export function setConfig(cfg, pass) {
  if (client) {
    try { client.close(); } catch {}
    client = null;
  }
  status.connected = false;
  status.error = null;
  config = cfg;
  password = pass;
  status.configured = Boolean(cfg && pass);
  status.account = cfg?.user || null;
}

function makeClient(cfg, pass) {
  return new ImapFlow({
    host: cfg.host,
    port: Number(cfg.port) || 993,
    secure: cfg.secure !== false,
    auth: { user: cfg.user, pass },
    logger: false,
    emitLogs: false,
    tls: { servername: cfg.host }
  });
}

export async function testConnection(cfg, pass) {
  const c = makeClient(cfg, pass);
  await c.connect();
  try {
    const list = await c.list();
    return list.map((m) => ({ path: m.path, specialUse: m.specialUse || null }));
  } finally {
    try { await c.logout(); } catch {}
  }
}

async function ensureClient() {
  if (client && client.usable) return client;
  if (client) {
    try { await client.logout(); } catch {}
    client = null;
  }
  client = makeClient(config, password);
  await client.connect();
  status.connected = true;
  status.error = null;
  return client;
}

async function detectBoxes(c) {
  const list = await c.list();
  const inbox =
    list.find((m) => String(m.path).toUpperCase() === 'INBOX') ||
    list.find((m) => m.specialUse === '\\Inbox') ||
    list[0];
  const sent =
    list.find((m) => m.specialUse === '\\Sent') ||
    list.find((m) => /(^|[./])(sent|sent items|送信済み(アイテム)?)$/i.test(String(m.path)));
  boxes = { inbox: inbox?.path || 'INBOX', sent: sent?.path || null };
  return boxes;
}

function decodePreviewPart(part, headers) {
  if (!part) return '';
  let bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
  const h = typeof headers === 'string' ? headers : '';

  if (/content-transfer-encoding:\s*base64/i.test(h)) {
    try {
      const clean = bytes.toString('ascii').replace(/\s+/g, '');
      bytes = Buffer.from(clean, 'base64');
    } catch {}
  } else if (/content-transfer-encoding:\s*quoted-printable/i.test(h)) {
    try {
      const raw = bytes.toString('utf8');
      const out = [];
      for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '=') {
          if (raw[i + 1] === '\r' && raw[i + 2] === '\n') { i += 2; continue; }
          if (raw[i + 1] === '\n') { i += 1; continue; }
          const hex = raw.slice(i + 1, i + 3);
          if (/^[0-9A-Fa-f]{2}$/.test(hex)) { out.push(parseInt(hex, 16)); i += 2; continue; }
        }
        out.push(ch.charCodeAt(0) & 0xff);
      }
      bytes = Buffer.from(out);
    } catch {}
  }

  const cs = (/charset\s*=\s*"?([\w.:-]+)"?/i.exec(h) || [])[1] || '';
  let text = decodeBytes(bytes, cs);

  if (/<(!doctype|html|body|div|p|br)/i.test(text)) text = stripHtml(text);
  return text.replace(/\s+/g, ' ').trim().slice(0, 280);
}

async function fetchBodyText(c, uid, structure, maxChars = 120_000) {
  const parts = [];
  const walk = (p) => {
    if (!p) return;
    if (p.childNodes) { p.childNodes.forEach(walk); return; }
    if (p.type && /^text\//i.test(p.type)) parts.push(p);
  };
  walk(structure);
  if (!parts.length && structure && /^text\//i.test(structure.type || '')) parts.push(structure);
  parts.sort((a, b) => (a.type === 'text/plain' ? 0 : 1) - (b.type === 'text/plain' ? 0 : 1));
  const out = [];
  let total = 0;
  for (const p of parts) {
    try {
      const dl = await c.download(String(uid), p.part || '1', { uid: true });
      const bufs = [];
      for await (const ch of dl.content) bufs.push(ch);
      let buf = Buffer.concat(bufs);
      if (buf.length > 120_000) buf = buf.slice(0, 120_000);
      let text = decodeBytes(buf, p.parameters?.charset);
      if (/^text\/html/i.test(p.type || '')) text = stripHtml(text);
      if (text) { out.push(text); total += text.length; }
    } catch {}
    if (total >= maxChars) break;
  }
  return out.join('\n');
}

function isBulkHeaders(headers) {
  if (!headers) return false;
  return /(^|\r?\n)(list-unsubscribe|list-id|precedence:\s*(bulk|junk|list)|auto-submitted:\s*(auto|auto-replied))/i.test(headers);
}

function buildEvent(role, msg, previewMsg, bodyText = '') {
  const env = previewMsg?.envelope || msg.envelope || {};
  const dateObj = msg.internalDate || previewMsg?.internalDate || env.date || new Date();
  const subject = env.subject || '(件名なし)';
  const from = env.from?.[0] || {};
  const to = env.to?.[0] || {};
  const headers = previewMsg?.headers ? previewMsg.headers.toString('utf8') : '';
  const part =
    previewMsg?.bodyParts?.get('1') ||
    previewMsg?.bodyParts?.get('TEXT') ||
    (previewMsg?.bodyParts ? previewMsg.bodyParts.values().next().value : null);
  let preview = decodePreviewPart(part, headers);
  if (!preview && bodyText) preview = bodyText.replace(/\s+/g, ' ').trim().slice(0, 280);
  // 折込日：本文に「折込日（納品日）：12/2」等があれば拾う
  const orikomiAt = role === 'inbox' ? parseOrikomiDate(bodyText || preview, dateObj.getTime()) : 0;

  const flags = msg.flags || previewMsg?.flags || new Set();
  const unread = role === 'inbox' && !flags.has('\\Seen');
  const bulk = role === 'inbox' && (isBulkHeaders(headers) || classifyBulk(from.address, from.name, subject));

  return {
    id: `i|${config.user}|${role}|${msg.uid}`,
    src: 'imap',
    account: config.user,
    accountLabel: config.user,
    folder: role,
    time: dateObj.getTime(),
    subject,
    topic: subject,
    fromName: from.name || from.address || '',
    fromEmail: from.address || '',
    toName: to.name || to.address || '',
    preview,
    orikomiAt,
    bulk,
    unread,
    mailbox: role === 'sent' ? boxes.sent : boxes.inbox
  };
}

function mergeEvents(prev, added) {
  const map = new Map();
  for (const e of prev) map.set(e.id, e);
  for (const e of added) map.set(e.id, e);
  return pruneByTime([...map.values()], 'time', Date.now() - 30 * 864e5)
    .sort((a, b) => b.time - a.time);
}

function friendlyError(e) {
  const msg = String(e?.message || e);
  if (/auth|login|credentials|invalid/i.test(msg)) {
    return 'IMAP認証に失敗しました（メールアドレスまたはパスワードを確認してください）';
  }
  if (/certificate|self signed/i.test(msg)) {
    return 'サーバー証明書の検証に失敗しました';
  }
  if (/ENOTFOUND|getaddrinfo|ECONNREFUSED|ETIMEDOUT/i.test(msg)) {
    return 'メールサーバーに接続できません（ホスト名・ポートを確認してください）';
  }
  return msg.slice(0, 300);
}

export async function syncNow() {
  if (!config || !password) return { skipped: true, reason: 'not-configured' };
  if (syncing) return syncing;

  syncing = (async () => {
    try {
      const c = await ensureClient();
      const b = await detectBoxes(c);
      const cutoff = Date.now() - 21 * 864e5;
      const added = [];

      const targets = [{ role: 'inbox', path: b.inbox }];
      if (b.sent) targets.push({ role: 'sent', path: b.sent });

      for (const target of targets) {
        const lock = await c.getMailboxLock(target.path);
        try {
          const uidValidity = String(c.mailbox?.uidValidity ?? '');
          const prev = seen[target.path];
          if (!prev || prev.uidValidity !== uidValidity) {
            seen[target.path] = { uidValidity, uids: [] };
          }
          const seenSet = new Set(seen[target.path].uids);
          const uids = await c.search({ since: new Date(cutoff) }, { uid: true });
          const newUids = (uids || []).filter((u) => !seenSet.has(u));
          if (!newUids.length) continue;

          const found = [];
          for (const part of chunk(newUids, 80)) {
            for await (const msg of c.fetch(part, {
              envelope: true,
              internalDate: true,
              flags: true,
              size: true
            }, { uid: true })) {
              found.push(msg);
            }
          }

          const newest = [...found]
            .sort((a, z) => (z.internalDate?.getTime() || 0) - (a.internalDate?.getTime() || 0))
            .slice(0, 40);
          const previewMap = new Map();

          if (newest.length) {
            for (const part of chunk(newest.map((m) => m.uid), 15)) {
              try {
                for await (const msg of c.fetch(part, {
                  envelope: true,
                  internalDate: true,
                  headers: true,
                  bodyStructure: true,
                  bodyParts: ['1']
                }, { uid: true })) {
                  previewMap.set(msg.uid, msg);
                }
              } catch {}
            }
          }

          // 受信メールは本文を丸ごとデコードして「折込日」を拾う
          const bodyTextMap = new Map();
          if (target.role === 'inbox') {
            for (const msg of newest) {
              const pm = previewMap.get(msg.uid);
              if (!pm?.bodyStructure) continue;
              try {
                bodyTextMap.set(msg.uid, await fetchBodyText(c, msg.uid, pm.bodyStructure));
              } catch {}
            }
          }

          for (const msg of found) {
            try {
              added.push(buildEvent(target.role, msg, previewMap.get(msg.uid), bodyTextMap.get(msg.uid) || ''));
            } catch {}
          }

          seen[target.path].uids = [...seen[target.path].uids, ...newUids].slice(-6000);
        } finally {
          lock.release();
        }
      }

      if (added.length) {
        events = mergeEvents(events, added);
        writeJson(EVENTS_FILE, events);
      }
      writeJson(SEEN_FILE, seen);

      status.lastSync = Date.now();
      status.connected = true;
      status.error = null;
      return { added: added.length, mailboxes: b };
    } catch (e) {
      status.error = friendlyError(e);
      status.connected = false;
      try { if (client) await client.logout(); } catch {}
      client = null;
      throw e;
    } finally {
      syncing = null;
    }
  })();

  return syncing;
}

export function disconnect() {
  if (client) {
    try { client.logout(); } catch {}
    client = null;
  }
}
