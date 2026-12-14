// 既存の受信イベント（imap-events.json）に折込日を後から埋める
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import { dpapi } from '../lib/secrets.mjs';
import { decodeBytes, parseOrikomiDate } from '../lib/orikomi.mjs';
import { stripHtml } from '../lib/util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const eventsFile = path.join(root, 'data', 'imap-events.json');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'data', 'imap-config.json'), 'utf8'));
const enc = fs.readFileSync(path.join(root, 'data', 'imap-secret.txt'), 'utf8').trim();
const pass = await dpapi('unprotect', enc);

const events = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
const cutoff = Date.now() - 21 * 864e5;
const targets = events.filter(
  (e) => e.folder === 'inbox' && e.time >= cutoff && typeof e.orikomiAt !== 'number'
);
console.log('targets:', targets.length);
if (!targets.length) process.exit(0);

const byUid = new Map();
for (const e of targets) {
  const uid = Number(String(e.id).split('|').pop());
  if (uid) byUid.set(uid, e);
}

const client = new ImapFlow({
  host: cfg.host, port: cfg.port, secure: true,
  auth: { user: cfg.user, pass },
  logger: false
});
await client.connect();
const lock = await client.getMailboxLock('INBOX');

async function fetchBodyText(uid, structure) {
  const parts = [];
  const walk = (p) => {
    if (!p) return;
    if (p.childNodes) { p.childNodes.forEach(walk); return; }
    if (p.type && /^text\//i.test(p.type)) parts.push(p);
  };
  walk(structure);
  parts.sort((a, b) => (a.type === 'text/plain' ? 0 : 1) - (b.type === 'text/plain' ? 0 : 1));
  const out = [];
  let total = 0;
  for (const p of parts) {
    try {
      const dl = await client.download(String(uid), p.part || '1', { uid: true });
      const bufs = [];
      for await (const ch of dl.content) bufs.push(ch);
      let buf = Buffer.concat(bufs);
      if (buf.length > 120_000) buf = buf.slice(0, 120_000);
      let text = decodeBytes(buf, p.parameters?.charset);
      if (/^text\/html/i.test(p.type || '')) text = stripHtml(text);
      if (text) { out.push(text); total += text.length; }
    } catch {}
    if (total >= 120_000) break;
  }
  return out.join('\n');
}

let hit = 0;
let done = 0;
try {
  const uids = [...byUid.keys()];
  for (let i = 0; i < uids.length; i += 25) {
    const chunk = uids.slice(i, i + 25);
    const msgs = [];
    for await (const m of client.fetch(chunk, { uid: true, bodyStructure: true }, { uid: true })) {
      msgs.push(m);
    }
    for (const m of msgs) {
      const e = byUid.get(m.uid);
      if (!e) continue;
      let at = 0;
      if (m.bodyStructure) {
        try {
          const text = await fetchBodyText(m.uid, m.bodyStructure);
          at = parseOrikomiDate(text, e.time);
        } catch {}
      }
      e.orikomiAt = at;
      if (at) hit++;
      done++;
    }
    console.log('done', done, '/', uids.length, 'hits', hit);
  }
} finally {
  lock.release();
  await client.logout();
}

fs.writeFileSync(eventsFile, JSON.stringify(events));
console.log('written', eventsFile, 'hits', hit);
process.exit(0);
