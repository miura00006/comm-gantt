import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'C:/Users/miura006/Desktop/003/comm-gantt';
const OUT = 'C:/Users/miura006/Downloads/comm-gantt-preview.html';

const ovRes = await fetch('http://127.0.0.1:7010/api/overview');
const ovFull = await ovRes.json();

// 画面に表示される行だけに絞り、UIが使わない重い項目（events等）を落として軽量化
const PREVIEW_FIELDS = ['id', 'source', 'category', 'ledgerNo', 'firstInAt', 'storeName', 'counterpart',
  'contentType', 'creator', 'other', 'title', 'chatName', 'callback', 'officeName', 'paperSize',
  'status', 'waitingHours', 'dueAt', 'lastAt', 'lastInAt', 'accountLabel'];
const nowMs = Date.now();
const weekAgo = nowMs - 7 * 864e5;
const d0 = new Date(nowMs);
const today0 = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
const isJoypack = (t) => t.source === 'teams' || t.callback === 'ジョイパック';
const isVisible = (t) => {
  if (t.source === 'manual') return true;
  if (!isJoypack(t)) return false;
  if (t.isBulk) return false;
  if ((t.lastAt || 0) >= weekAgo) return true;
  if (t.dueAt && t.dueAt >= today0) return true;
  return false;
};
const slimThreads = ovFull.threads.filter(isVisible).map((t) => {
  const o = {};
  for (const k of PREVIEW_FIELDS) if (t[k] !== undefined) o[k] = t[k];
  return o;
});
const ov = { ...ovFull, threads: slimThreads };
const json = JSON.stringify(ov).replace(/<\//g, '<\\/');
console.error('full', JSON.stringify(ovFull).length, 'slim', json.length, 'threads', ovFull.threads.length, '->', slimThreads.length);

let html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
let app = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');

const stamp = new Date();
const pad = (n) => String(n).padStart(2, '0');
const nowLabel = `${stamp.getFullYear()}/${stamp.getMonth() + 1}/${stamp.getDate()} ${pad(stamp.getHours())}:${pad(stamp.getMinutes())}`;

const shim = `// ---- プレビュー用シム（単一HTML・閲覧用スナップショット） ----
window.__PREVIEW_DATA__ = ${json};
(function () {
  const store = window.__PREVIEW_DATA__;
  const H = { 'Content-Type': 'application/json' };
  const ok = (o) => new Response(JSON.stringify(o), { status: 200, headers: H });
  const realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = async function (url, opts) {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    if (u.indexOf('/api/overview') === 0) return ok(store);
    if (method !== 'GET') {
      let b = {};
      try { b = JSON.parse((opts && opts.body) || '{}'); } catch {}
      if (u === '/api/ledger-state') {
        const t = store.threads.find((x) => x.id === b.id);
        if (t) t.category = b.value;
      } else if (u === '/api/ledger-field') {
        const t = store.threads.find((x) => x.id === b.id);
        if (t) {
          const isDate = b.field === 'firstInAt' || b.field === 'nyukouAt' || b.field === 'orikomiAt';
          t[b.field] = isDate ? (Number(b.value) || 0) : (b.value == null ? '' : String(b.value));
        }
      } else if (u === '/api/ledger-row-delete') {
        const i = store.threads.findIndex((x) => x.id === b.id);
        if (i >= 0) store.threads.splice(i, 1);
      }
      return ok({ ok: true });
    }
    if (realFetch) { try { return await realFetch(url, opts); } catch {} }
    return new Response(JSON.stringify({ error: 'preview' }), { status: 404, headers: H });
  };
})();`;

const previewCss = `
/* ---- プレビュー用 ---- */
.pvnote { flex: none; background: #fff4c2; border-bottom: 1px solid #e0c34a; padding: 4px 14px; font-size: 11px; color: #5a4700; }
.pvnote b { color: #7a3d00; }
.dlrange, .fsep, #btnAddRow, #btnSync, #btnSettings { display: none !important; }
`;

const cssTag = '<link rel="stylesheet" href="styles.css">';
const jsTag = '<script src="app.js"></script>';
if (!html.includes(cssTag) || !html.includes(jsTag)) { console.error('tags not found', html.includes(cssTag), html.includes(jsTag)); process.exit(1); }
html = html.replace(cssTag, () => `<style>\n${css}\n${previewCss}\n</style>`);
html = html.replace(jsTag, () => `<script>\n${shim}\n</script>\n<script>\n${app}\n</script>`);
html = html.replace('<div class="app">', () => `<div class="app">\n  <div class="pvnote"><b>プレビュー</b>（${nowLabel} 時点のスナップショット）— 閲覧用です。操作は試せますが、変更は保存されません・Excelダウンロードは使えません。</div>`);

if (html.includes(cssTag) || html.includes(jsTag)) {
  console.error('inline failed'); process.exit(1);
}
fs.writeFileSync(OUT, html, 'utf8');
console.log('written', OUT, Buffer.byteLength(html), 'bytes; threads=' + ov.threads.length);
