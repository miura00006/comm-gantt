import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const PUBLIC_DIR = path.join(ROOT, 'public');

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(file); } catch {}
    fs.renameSync(tmp, file);
  }
}

export function normalizeSubject(subject) {
  let t = (subject || '').trim();
  if (!t) return '(件名なし)';
  const re = /^(re|fw|fwd|返信|転送)\s*[:：]\s*/i;
  let prev;
  do {
    prev = t;
    t = t.replace(re, '');
  } while (t !== prev);
  return t.trim() || '(件名なし)';
}

export function stripHtml(html) {
  if (!html) return '';
  let t = String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; }
    })
    .replace(/&#(\d+);/g, (m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ' '; }
    })
    .replace(/\s+/g, ' ')
    .trim();
  return t;
}

// Teams 本文用：段落・改行を \n として残す（1通に複数案件が並ぶため行構造が要る）
export function stripHtmlLines(html) {
  if (!html) return '';
  return String(html)
    .replace(/>\s+</g, '><')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ' '; }
    })
    .replace(/&#(\d+);/g, (m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)); } catch { return ' '; }
    })
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

export function pruneByTime(array, timeKey, cutoffMs) {
  return array.filter((x) => Number(x[timeKey]) >= cutoffMs);
}

export function toMs(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

export function isSameLocalDay(aMs, bMs) {
  const a = new Date(aMs);
  const b = new Date(bMs);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

export function shortAccount(address) {
  if (!address) return '';
  const at = address.indexOf('@');
  if (at < 0) return address;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  return `${local}@${domain}`;
}

export function classifyBulk(address, name, subject) {
  const addr = String(address || '');
  const nm = String(name || '');
  const subj = String(subject || '');
  if (/no-?reply|newsletter|magazine|notification|notifications/i.test(addr)) return true;
  if (/@(mail\.)?yahoo\.|@.*\.sendgrid\.net|@.*\.mailchimp|@.*\.salesforce|@.*\.amazonses\.com/i.test(addr)) return true;
  if (/no-?reply|newsletter|メルマガ|配信|notification/i.test(nm)) return true;
  if (/メルマガ|おすすめ情報|配信停止|ニュースレター|週刊|◆◇◆|ニックネームで呼んで/i.test(subj)) return true;
  return false;
}

export function decodeQuotedPrintable(text) {
  if (!text || text.indexOf('=') < 0) return text;
  try {
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '=') {
        if (text[i + 1] === '\r' && text[i + 2] === '\n') { i += 2; continue; }
        if (text[i + 1] === '\n') { i += 1; continue; }
        const hex = text.slice(i + 1, i + 3);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) { bytes.push(parseInt(hex, 16)); i += 2; continue; }
      }
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return text;
  }
}
