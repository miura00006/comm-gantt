// 制作台帳の PDF を生成する。
// HTML を組み立て、インストール済みの Chrome / Edge をヘッドレス起動して --print-to-pdf で出力する
// （追加の依存ライブラリは使わない）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { LEDGER_HEAD } from './ledger-xlsx.mjs';

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

// 状態ごとの行色（Excel出力と同じ配色）
const ROW_STYLE = {
  '新規依頼': 'background:#d6eef8;',
  '修正依頼': 'background:#ffff00;',
  '入稿依頼': 'background:#ffd6e0;',
  '入稿送信済み': 'background:#595959;color:#ffffff;'
};

const COL_W = ['9%', '7%', '11%', '7%', '24%', '8%', '6%', '12%', '16%'];
const CENTER_COLS = new Set([1, 5, 6]);

/**
 * 台帳の HTML（A4横・印刷用）を組み立てる
 * @param {{category:string, cells:(string|number)[]}[]} items
 * @param {{title?:string, period?:string, printedAt?:string}} opts
 * @returns {string}
 */
export function buildLedgerHtml(items, opts = {}) {
  const title = opts.title || 'ジョイパック制作台帳';
  const period = opts.period || '';
  const printedAt = opts.printedAt || '';
  const head = LEDGER_HEAD.map((h, i) =>
    `<th style="width:${COL_W[i]}" class="${i === 0 || i === 2 || i === 3 || i === 4 || i === 7 || i === 8 ? 'l' : ''}">${esc(h)}</th>`
  ).join('');
  const rows = items.length
    ? items.map((row) => {
      const st = ROW_STYLE[row.category] || '';
      const tds = row.cells.map((v, i) =>
        `<td class="${CENTER_COLS.has(i) ? 'c' : 'l'}">${esc(v)}</td>`
      ).join('');
      return `<tr style="${st}">${tds}</tr>`;
    }).join('')
    : `<tr><td class="l" colspan="${LEDGER_HEAD.length}">該当するデータはありません。</td></tr>`;
  const meta = [period, `${items.length}件`, printedAt ? `出力 ${printedAt}` : ''].filter(Boolean).join('　/　');
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  @page { size: A4 landscape; margin: 10mm 8mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    font-family: "Meiryo UI", "Meiryo", "Yu Gothic UI", "Yu Gothic", sans-serif;
    font-size: 8pt; color: #1f1f1f;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .head { display: flex; align-items: baseline; justify-content: space-between; margin: 0 0 4mm; }
  .head h1 { margin: 0; font-size: 14pt; letter-spacing: .03em; }
  .head .meta { font-size: 8.5pt; color: #444; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; break-inside: avoid; }
  th {
    background: #d9d9d9; border: 0.4pt solid #a8a8a8; padding: 3pt 4pt;
    font-size: 8pt; font-weight: 700; text-align: center; white-space: nowrap;
  }
  td {
    border: 0.4pt solid #bdbdbd; padding: 2.5pt 4pt; font-size: 8pt; line-height: 1.25;
    word-break: break-all; overflow-wrap: anywhere; vertical-align: middle;
  }
  th.l, td.l { text-align: left; }
  th:not(.l), td.c { text-align: center; }
  td { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  td.l { white-space: normal; }
</style>
</head>
<body>
  <div class="head">
    <h1>${esc(title)}</h1>
    <div class="meta">${esc(meta)}</div>
  </div>
  <table>
    <thead><tr>${head}</tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
}

function findBrowser() {
  const cands = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);
  for (const p of cands) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return '';
}

function runChrome(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const child = spawn(bin, args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve({ code: -1, error: 'タイムアウト' });
    }, timeoutMs);
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, error: String(e?.message || e) });
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code });
    });
  });
}

/**
 * 台帳 PDF を生成して Buffer で返す
 * @param {{category:string, cells:(string|number)[]}[]} items
 * @param {{title?:string, period?:string, printedAt?:string}} opts
 * @returns {Promise<Buffer>}
 */
export async function buildLedgerPdf(items, opts = {}) {
  const bin = findBrowser();
  if (!bin) throw new Error('PDF出力に使う Chrome / Edge が見つかりません');
  const html = buildLedgerHtml(items, opts);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pdf-'));
  const htmlPath = path.join(dir, 'ledger.html');
  const pdfPath = path.join(dir, 'ledger.pdf');
  const userDir = path.join(dir, 'profile');
  try {
    fs.writeFileSync(htmlPath, html, 'utf8');
    const url = pathToFileURL(htmlPath).href;
    const args = [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions', '--disable-background-networking',
      `--user-data-dir=${userDir}`,
      '--no-pdf-header-footer',
      `--print-to-pdf=${pdfPath}`,
      url
    ];
    const r = await runChrome(bin, args, 30000);
    if (r.code !== 0 && !fs.existsSync(pdfPath)) {
      throw new Error(`PDF生成に失敗しました（${r.error || `exit ${r.code}`}）`);
    }
    // 書き出し完了を少し待つ
    for (let i = 0; i < 20; i++) {
      if (fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 0) break;
      await new Promise((res) => setTimeout(res, 150));
    }
    if (!fs.existsSync(pdfPath)) throw new Error('PDFファイルが作成されませんでした');
    const buf = fs.readFileSync(pdfPath);
    if (!buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('PDFの内容が不正です');
    return buf;
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); } catch {}
  }
}
