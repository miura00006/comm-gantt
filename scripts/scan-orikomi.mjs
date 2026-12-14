// 折込日の書かれ方を実メールから調査する一時スクリプト
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import { dpapi } from '../lib/secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'data', 'imap-config.json'), 'utf8'));
const enc = fs.readFileSync(path.join(root, 'data', 'imap-secret.txt'), 'utf8').trim();
const pass = await dpapi('unprotect', enc);

function decodeBytes(buf, charset) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {}
  let cs = String(charset || '').toLowerCase().replace(/^"|"$/g, '');
  if (cs === 'iso2022jp') cs = 'iso-2022-jp';
  if (cs && cs !== 'utf-8' && cs !== 'us-ascii' && cs !== 'ascii') {
    try {
      return new TextDecoder(cs).decode(buf);
    } catch {}
  }
  return buf.toString('utf8');
}

const client = new ImapFlow({
  host: cfg.host, port: cfg.port, secure: true,
  auth: { user: cfg.user, pass },
  logger: false
});
await client.connect();
const lock = await client.getMailboxLock('INBOX');
const since = new Date(Date.now() - 14 * 864e5);
let n = 0;
let hits = 0;
try {
  const msgs = [];
  for await (const msg of client.fetch({ since }, { uid: true, envelope: true, bodyStructure: true })) {
    msgs.push(msg);
  }
  n = msgs.length;
  for (const msg of msgs) {
    const texts = [];
    const walk = (part) => {
      if (!part) return;
      if (part.childNodes) part.childNodes.forEach(walk);
      else if (part.type && /^text\//i.test(part.type)) texts.push(part);
    };
    walk(msg.bodyStructure);
    for (const part of texts) {
      let buf;
      try {
        const dl = await client.download(String(msg.uid), part.part, { uid: true });
        const chunks = [];
        for await (const c of dl.content) chunks.push(c);
        buf = Buffer.concat(chunks);
      } catch { continue; }
      const cs = (part.parameters && part.parameters.charset) || '';
      const text = decodeBytes(buf, cs);
      if (/折込|折り込|折込み|オリコミ|おりこみ/.test(text)) {
        hits++;
        console.log('=== uid', msg.uid, '|', msg.envelope?.subject, '| part', part.part);
        const lines = text.split(/\r?\n/).filter((l) => /折込|折り込|折込み|オリコミ|おりこみ/.test(l));
        for (const l of lines.slice(0, 8)) console.log('   ', l.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 240));
        break;
      }
    }
  }
} finally {
  lock.release();
  await client.logout();
}
console.log('scanned', n, 'messages, parts with 折込:', hits);
process.exit(0);
