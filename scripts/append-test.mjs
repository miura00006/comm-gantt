// テストメール投入（IMAP APPEND）。SMTP送信がサーバー側で拒否されたため、
// p-1 の INBOX に直接1通入れて自動入力を検証する。パスワードは表示しない。
import fs from 'node:fs';
import path from 'node:path';
import { ImapFlow } from 'imapflow';
import { DATA_DIR } from '../lib/util.mjs';
import { dpapi } from '../lib/secrets.mjs';

const cfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'imap-config.json'), 'utf8'));
const pass = await dpapi('unprotect', fs.readFileSync(path.join(DATA_DIR, 'imap-secret.txt'), 'utf8').trim());
let mail;
try {
  mail = JSON.parse(fs.readFileSync(path.join(DATA_DIR, '_mail.json'), 'utf8'));
} catch {
  mail = { subject: 'テストメール　自動入力確認', body: '自動入力テスト用のメールです。' };
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const user = cfg.user;
const to = mail.to || user;

const client = new ImapFlow({
  host: cfg.host,
  port: Number(cfg.port) || 993,
  secure: true,
  auth: { user, pass },
  logger: false,
  emitLogs: false,
  tls: { servername: cfg.host }
});

await client.connect();
const raw = [
  `From: "サクラセッケイ テスト" <${user}>`,
  `To: <${to}>`,
  `Subject: =?UTF-8?B?${b64(mail.subject)}?=`,
  `Date: ${new Date().toUTCString()}`,
  `Message-ID: <test-${Date.now()}@sakura-ad.com>`,
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=UTF-8',
  'Content-Transfer-Encoding: 8bit',
  '',
  mail.body || '自動入力テスト用のメールです。',
  ''
].join('\r\n');

const folder = mail.folder || 'INBOX';
const res = await client.append(folder, Buffer.from(raw, 'utf8'), [], new Date());
console.log('APPENDED to', folder, JSON.stringify(mail.subject), res ? `(uid ${res.uid})` : '');
await client.logout();
process.exit(0);
