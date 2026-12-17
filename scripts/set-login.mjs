// ダッシュボードのログインID・パスワードを登録する（即時反映・サーバー再起動不要）
// 使い方: node scripts/set-login.mjs <ID> <パスワード>

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');

const args = process.argv.slice(2);
const id = String(args[0] || '').trim();
const password = String(args[1] || '');

if (!id || !password) {
  console.error('使い方: node scripts/set-login.mjs <ID> <パスワード>');
  process.exit(1);
}
if (password.length < 8) {
  console.error('パスワードは8文字以上にしてください。');
  process.exit(1);
}

fs.mkdirSync(DATA_DIR, { recursive: true });
const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(password, Buffer.from(salt, 'hex'), 32).toString('hex');
const secret = crypto.randomBytes(32).toString('hex');

fs.writeFileSync(
  AUTH_FILE,
  JSON.stringify({ id, salt, hash, secret, createdAt: new Date().toISOString() }, null, 2),
  'utf8'
);
try { fs.chmodSync(AUTH_FILE, 0o600); } catch {}

console.log(`ログイン情報を保存しました（ID: ${id}）。既存のログインセッションは無効になりました。`);
