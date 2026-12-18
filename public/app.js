'use strict';

const $ = (sel) => document.querySelector(sel);

// 状態は6項目（Teamsの会話から自動判定、クリックで手動変更）
const STATES = ['新規依頼', '新規送信済み', '修正依頼', '修正送信済み', '入稿依頼', '入稿送信済み'];
const STATE_STYLE = {
  新規依頼: { tag: 'new-req', row: 'row-new' },
  新規送信済み: { tag: 'new-sent', row: '' },
  修正依頼: { tag: 'fix-req', row: 'row-fix' },
  修正送信済み: { tag: 'fix-sent', row: '' },
  入稿依頼: { tag: 'nyuko-req', row: 'row-nyuko' },
  入稿送信済み: { tag: 'nyuko-sent', row: 'row-nyuko-sent' }
};

// 業務内容ボタンの巡回順（6状態）と色
const CONTENT_FILTERS = [...STATES];
const CONTENT_STYLE = {
  新規依頼: 'c-new-req',
  新規送信済み: 'c-new-sent',
  修正依頼: 'c-fix-req',
  修正送信済み: 'c-fix-sent',
  入稿依頼: 'c-nyuko-req',
  入稿送信済み: 'c-nyuko-sent'
};

// 制作者の巡回候補（クリックで順に切替、最後の空欄でクリア）
const CREATOR_OPTIONS = ['000', '003', '005', '007', '006', '008', '009', '多人', '001', ''];

const state = {
  data: null,
  search: '',
  hideNyukoSent: false, // 業務確認: ONで入稿送信済みの行を隠す
  contentFilter: '',    // 業務内容: ''=全件
  settings: null,
  fetching: false,
  pendingTags: 0,
  editing: false,
  epoch: 0,
  lastToastError: ''
};

/* ---------- utils ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

const pad = (n) => String(n).padStart(2, '0');

function fmtMD(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtDT(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 先方（ジョイパック）からの最後の指示（受信）時刻と、そこからの経過時間
function instructionInfo(t) {
  const base = t.lastInAt || t.firstInAt || 0;
  if (!base) return null;
  return { base, h: Math.max(0, (Date.now() - base) / 3600000) };
}

// クリップボードへコピー（Clipboard API が使えない環境では execCommand で代替）
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (e) { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (e) {
    return false;
  }
}

// 件名統合: 台帳No + 拠点 + 制作内容（Teamsの元コードと同じ並び）
function mergedSubject(t) {
  const head = `${t.ledgerNo || ''}${t.storeName || ''}`;
  return [head, t.contentType || ''].filter(Boolean).join('／');
}

function fmtElapsed(info) {
  if (!info) return '';
  if (info.h < 1) return `${Math.max(1, Math.round(info.h * 60))}分`;
  return `${Math.floor(info.h)}時間`;
}

// 「12/14」「12-14」「2026/12/14」をその日の0時のepochへ
function parseMD(input) {
  const s = String(input || '').trim();
  const m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/)
    || s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/);
  if (!m) return null;
  const y = m.length === 4 ? Number(m[1]) : new Date().getFullYear();
  const mo = Number(m[m.length - 2]);
  const d = Number(m[m.length - 1]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return new Date(y, mo - 1, d).getTime();
}

function fmtClock(ms) {
  if (!ms) return '--:--:--';
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const min = ms / 60000;
  if (min < 60) return `${Math.max(1, Math.round(min))}分`;
  const h = min / 60;
  if (h < 72) return `${h.toFixed(1)}h`;
  return `${(h / 24).toFixed(1)}日`;
}

function toast(msg, isErr) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'show' + (isErr ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = ''; }, 3200);
}

async function api(path, options) {
  const res = await fetch(path, {
    headers: options?.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
    body: options?.body ? JSON.stringify(options.body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

/* ---------- rendering ---------- */

// 本日（このPCのローカル日付）のメールかどうか
const PAST_WEEK_MS = 7 * 864e5;

// 過去1週間（今から7日前まで）に動きがあったか
function isPastWeek(ts) {
  return Boolean(ts) && ts >= Date.now() - PAST_WEEK_MS;
}

function isRecentThread(t) {
  return isPastWeek(t.lastAt || t.firstInAt);
}

function startOfToday() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
}

// Teams案件は「過去1週間に動いた」または「納品日（案件コードの日付）が今日以降」なら表示
function isTeamsVisible(t) {
  if (t.isBulk) return false;
  if (isPastWeek(t.lastAt)) return true;
  if (t.dueAt && t.dueAt >= startOfToday()) return true;
  return false;
}

function matchHay(t, q) {
  const hay = [
    t.ledgerNo, t.officeName, t.storeName, t.contentType, t.paperSize, t.creator, t.other,
    t.counterpart, t.title, t.category, t.accountLabel, t.callback, t.chatName
  ].join(' ').toLowerCase();
  return hay.includes(q);
}

// ジョイパック専用: Teams（ジョイパック）由来の案件だけを表示する
function isJoypackThread(t) {
  return t.source === 'teams' || t.callback === 'ジョイパック';
}

// 業務確認・業務内容ボタンによる絞り込み
function matchWorkFilter(t) {
  if (state.hideNyukoSent && t.category === '入稿送信済み') return false;
  const f = state.contentFilter;
  if (!f) return true;
  return t.category === f;
}

// 日付窓・ジョイパック判定・検索だけを適用した基本の表示対象
function rowBaseMatch(t, q) {
  // 手動で追加した行は日付に関係なくずっと表示
  if (t.source === 'manual') return !q || matchHay(t, q);
  // AlineZ connect の制作発注一覧（状態はこちら目線の6状態に変換済み）
  if (t.source === 'alinez') return !q || matchHay(t, q);
  if (!isJoypackThread(t)) return false;
  if (!isTeamsVisible(t)) return false;
  return !q || matchHay(t, q);
}

function ledgerRows() {
  const data = state.data;
  if (!data) return [];
  const q = state.search.trim().toLowerCase();
  // 台帳の対象は Connect（AlineZ）の発注と手動追加行のみ（2026-12-17 ユーザー指定）。
  // Teams/メール由来の行はデータとしては残るが一覧には出さない。
  const list = data.threads.filter((t) => {
    if (t.source !== 'alinez' && t.source !== 'manual') return false;
    return rowBaseMatch(t, q) && matchWorkFilter(t);
  });
  return list.sort((a, b) =>
    (b.firstInAt || b.lastAt) - (a.firstInAt || a.lastAt) || b.lastAt - a.lastAt);
}

function render() {
  if (!state.data) return;
  const data = state.data;
  // 台帳は Connect（AlineZ）の発注と手動追加行で構成（2026-12-17 ユーザー指定）
  const alzAll = data.threads.filter((t) => t.source === 'alinez');
  const manualAll = data.threads.filter((t) => t.source === 'manual');
  const alzReq = alzAll.filter((t) => /依頼$/.test(String(t.category || ''))).length;
  const alzSent = alzAll.length - alzReq;

  $('#syncInfo').textContent = `最終同期 ${fmtClock(data.sync?.lastSync)}`;

  const alzSync = data.sync?.alinez || {};
  const dot = (on, label, err) =>
    `<span><i class="dot ${on ? 'ok' : err ? 'err' : 'ng'}"></i>${label}</span>`;
  $('#connInfo').innerHTML = dot(Boolean(alzSync.configured) && !alzSync.error, 'AlineZ', alzSync.error);

  $('#metaLine').innerHTML = alzSync.configured
    ? `<span title="AlineZ connect 制作発注一覧（最終取得 ${esc(fmtDT(alzSync.fetchedAt || 0))}）">` +
      `AlineZ（Connect） <b>${alzAll.length}件</b>（依頼 ${alzReq}件・送信済み ${alzSent}件）</span>` +
      (manualAll.length ? ` ・ <span title="手動で追加した行">手動 ${manualAll.length}件</span>` : '') +
      (alzSync.error ? ` ・ <span class="errtext">取得エラー：${esc(alzSync.error)}</span>` : '')
    : 'AlineZ connect 未設定 — 右上の「接続設定」から設定してください';

  const fbtnCheck = $('#btnWorkCheck');
  if (fbtnCheck) {
    fbtnCheck.classList.toggle('on', state.hideNyukoSent);
    fbtnCheck.setAttribute('aria-pressed', state.hideNyukoSent ? 'true' : 'false');
    fbtnCheck.textContent = state.hideNyukoSent ? '業務確認：ON' : '業務確認';
  }
  const fbtnType = $('#btnWorkType');
  if (fbtnType) {
    const f = state.contentFilter;
    fbtnType.textContent = f || '業務内容';
    fbtnType.className = 'fbtn' + (f && CONTENT_STYLE[f] ? ' ' + CONTENT_STYLE[f] : '');
  }

  const list = ledgerRows();
  const tbody = $('#tbody');
  if (!list.length) {
    const filtering = state.hideNyukoSent || state.contentFilter;
    const msg = state.search.trim()
      ? 'AlineZ（Connect）の発注で該当するものがありません。検索語を変えてみてください。'
      : filtering
        ? '条件に合う案件はありません。（業務確認・業務内容ボタンで表示を切り替えられます）'
        : (alzAll.length || manualAll.length)
          ? 'AlineZ（Connect）の発注はありません。'
          : 'まだデータがありません。右上の「接続設定」から AlineZ connect を設定して同期してください。';
    tbody.innerHTML = `<tr class="empty-row"><td colspan="12">${esc(msg)}</td></tr>`;
    $('#footInfo').textContent = '—';
    return;
  }

  tbody.innerHTML = list.map((t) => {
    const isManual = t.source === 'manual';
    const stl = STATE_STYLE[t.category] || null;
    const clickable = Boolean(stl) || (isManual && !t.category);
    const tagTip = t.alinezStatus
      ? `AlineZ表示：${t.alinezStatus}${clickable ? '（クリックで次の状態へ・Shift+クリックで戻る）' : ''}`
      : (clickable ? 'クリックで次の状態へ（Shift+クリックで戻る）' : '');
    const tag = t.category
      ? `<span class="tag ${stl ? stl.tag : 'other'}${clickable ? ' click' : ''}" ` +
        `data-id="${esc(t.id)}" title="${esc(tagTip)}">${esc(t.category)}</span>`
      : isManual
        ? `<span class="tag other click" data-id="${esc(t.id)}" title="クリックで「新規依頼」から設定">＋状態</span>`
        : '';
    const titleAttr = esc(t.chatName ? `${t.title || ''}（${t.chatName}）` : (t.title || ''));
    const instr = instructionInfo(t);
    const cell = (field, text, cls, tip) =>
      `<td class="${cls ? cls + ' ' : ''}edit" data-id="${esc(t.id)}" data-field="${field}"` +
      `${tip !== undefined ? ` title="${esc(tip)}"` : ''}>${esc(text)}</td>`;
    return `
      <tr class="${stl && stl.row ? stl.row : ''}" title="${titleAttr}">
        ${cell('ledgerNo', t.ledgerNo, 'l no')}
        ${cell('firstInAt', fmtMD(t.firstInAt), '', 'ダブルクリックで編集')}
        ${cell('deadlineAt', fmtMD(t.deadlineAt), '', '入稿期限（ダブルクリックで編集）')}
        ${cell('storeName', t.storeName, 'l', t.storeName)}
        ${cell('counterpart', t.counterpart, 'l', t.counterpart)}
        ${cell('contentType', t.contentType, 'l', t.contentType)}
        <td>${tag}</td>
        <td class="elapsed${instr && instr.h >= 24 ? ' over' : ''}"${instr ? ` title="先方指示 ${esc(fmtDT(instr.base))}"` : ''}>${esc(fmtElapsed(instr))}</td>
        <td class="creatorcell"><span class="creatorcycle" data-id="${esc(t.id)}" title="クリックで制作者を切り替え（Shift+クリックで戻る）">${esc(t.creator || '')}</span></td>
        ${cell('other', t.other || '', 'l other', t.other ? 'ダブルクリックで編集（自由記入）' : 'ダブルクリックで入力（自由記入）')}
        <td class="l merged" data-copy="${esc(mergedSubject(t))}" title="クリックでコピー">${esc(mergedSubject(t))}</td>
        <td class="delcell"><button class="rowdel" data-id="${esc(t.id)}" title="この行を削除">×</button></td>
      </tr>`;
  }).join('');

  const manualCount = list.filter((t) => t.source === 'manual').length;
  $('#footInfo').textContent =
    `表示 ${list.length}件${manualCount ? `（うち手動 ${manualCount}件）` : ''} / AlineZ（Connect） ${alzAll.length}件 ・ 自動更新：AlineZ 5分 ・ 制作者はクリックで切替、セルはダブルクリックで編集、右端の×で削除（このPC内のみ）`;
}

/* ---------- data loading ---------- */

async function refresh() {
  if (state.fetching || state.pendingTags || state.editing) return;
  state.fetching = true;
  const epoch = state.epoch;
  try {
    const data = await api('/api/overview');
    if (epoch !== state.epoch) return; // 種類変更後の古い応答は捨てる
    state.data = data;
    render();
    const err = state.data.sync?.imap?.error || state.data.sync?.graph?.error;
    if (err && err !== state.lastToastError) {
      state.lastToastError = err;
      toast(err, true);
    }
    if (!err) state.lastToastError = '';
  } catch (e) {
    console.warn('overview fetch failed', e);
  } finally {
    state.fetching = false;
  }
}

/* ---------- events ---------- */

$('#search').addEventListener('input', (ev) => {
  state.search = ev.target.value;
  render();
});

// 業務確認: 入稿送信済みの行を表示／非表示
$('#btnWorkCheck').addEventListener('click', () => {
  state.hideNyukoSent = !state.hideNyukoSent;
  render();
});

// 業務内容: 全件 → 新規依頼 → 新規送信済み → 修正依頼 → 修正送信済み → 入稿依頼 → 入稿送信済み → 全件
const btnWorkType = $('#btnWorkType');
if (btnWorkType) {
  btnWorkType.addEventListener('click', () => {
    const order = ['', ...CONTENT_FILTERS];
    const i = order.indexOf(state.contentFilter);
    state.contentFilter = order[(i + 1) % order.length];
    render();
  });
}

// 期間指定のExcelダウンロード: 初期値は当月1日〜今日
(() => {
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const now = new Date();
  const from = $('#dlFrom'), to = $('#dlTo');
  if (from && !from.value) from.value = ymd(new Date(now.getFullYear(), now.getMonth(), 1));
  if (to && !to.value) to.value = ymd(now);
})();

$('#btnXlsx').addEventListener('click', () => {
  const from = $('#dlFrom').value;
  const to = $('#dlTo').value;
  if (!from || !to) { alert('開始日と終了日を指定してください。'); return; }
  if (from > to) { alert('開始日は終了日以前にしてください。'); return; }
  const a = document.createElement('a');
  a.href = `/api/ledger-xlsx?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
});

const btnPdf = $('#btnPdf');
if (btnPdf) {
  btnPdf.addEventListener('click', async () => {
    const from = $('#dlFrom').value;
    const to = $('#dlTo').value;
    if (!from || !to) { alert('開始日と終了日を指定してください。'); return; }
    if (from > to) { alert('開始日は終了日以前にしてください。'); return; }
    btnPdf.disabled = true;
    const label = btnPdf.textContent;
    btnPdf.textContent = 'PDF作成中…';
    try {
      const res = await fetch(`/api/ledger-pdf?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('pdf')) {
        let err = `HTTP ${res.status}`;
        try { const j = await res.json(); if (j?.error) err = j.error; } catch {}
        throw new Error(err);
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') || '';
      const m = /filename\*=UTF-8''([^;]+)/i.exec(disp);
      const name = m ? decodeURIComponent(m[1]) : `ジョイパック台帳_${from}_${to}.pdf`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast('PDFをダウンロードしました');
    } catch (e) {
      toast(`PDF作成に失敗しました：${e.message}`, true);
    } finally {
      btnPdf.disabled = false;
      btnPdf.textContent = label;
    }
  });
}

$('#tbody').addEventListener('click', async (ev) => {
  // 行の削除（右端の×）
  const del = ev.target.closest('.rowdel');
  if (del) {
    const id = del.dataset.id;
    const t = state.data?.threads.find((x) => x.id === id);
    if (!t) return;
    const label = mergedSubject(t) || t.title || '';
    if (!window.confirm(label ? `本当に削除しますか？\n\n${label}` : '本当に削除しますか？')) return;
    const isManual = t.source === 'manual';
    const idx = state.data.threads.indexOf(t);
    state.epoch++;
    if (idx >= 0) state.data.threads.splice(idx, 1);
    render();
    try {
      await api('/api/ledger-row-delete', { method: 'POST', body: { id } });
      toast(isManual ? '行を削除しました' : '行を削除しました（同じ案件に新着が来ると再表示されます）');
    } catch (e) {
      if (idx >= 0) state.data.threads.splice(idx, 0, t);
      render();
      toast(e.message, true);
    }
    return;
  }

  const mEl = ev.target.closest('.merged');
  if (mEl && state.data) {
    const text = mEl.dataset.copy || '';
    if (!text) return;
    const ok = await copyText(text);
    toast(ok ? '件名をコピーしました' : 'コピーできませんでした', !ok);
    return;
  }

  const cc = ev.target.closest('.creatorcycle');
  if (cc) {
    if (state.pendingTags) return;
    const t = state.data?.threads.find((x) => x.id === cc.dataset.id);
    if (!t) return;
    const cur = String(t.creator || '');
    const idx = CREATOR_OPTIONS.indexOf(cur);
    const next = idx < 0
      ? CREATOR_OPTIONS[0]
      : CREATOR_OPTIONS[(idx + (ev.shiftKey ? -1 : 1) + CREATOR_OPTIONS.length) % CREATOR_OPTIONS.length];
    const prev = t.creator;
    state.pendingTags++;
    state.epoch++;
    t.creator = next;
    render();
    toast(next ? `制作者を「${next}」にしました` : '制作者を空欄にしました');
    try {
      await api('/api/ledger-field', { method: 'POST', body: { id: t.id, field: 'creator', value: next } });
    } catch (e) {
      t.creator = prev;
      render();
      toast(e.message, true);
    } finally {
      state.pendingTags--;
    }
    return;
  }

  const el = ev.target.closest('.tag.click');
  if (!el || state.pendingTags) return;
  const t = state.data?.threads.find((x) => x.id === el.dataset.id);
  if (!t) return;
  let next;
  if (STATES.includes(t.category)) {
    const i = STATES.indexOf(t.category);
    next = STATES[(i + (ev.shiftKey ? STATES.length - 1 : 1)) % STATES.length];
  } else if (t.source === 'manual' && !t.category) {
    // 手動行の「＋状態」：クリックで「新規依頼」から設定開始
    next = ev.shiftKey ? STATES[STATES.length - 1] : STATES[0];
  } else {
    return;
  }
  const prev = t.category;
  // 先に画面へ反映し、保存は背後で行う
  state.pendingTags++;
  state.epoch++;
  t.category = next;
  render();
  toast(`状態を「${next}」にしました`);
  try {
    await api('/api/ledger-state', { method: 'POST', body: { id: t.id, value: next } });
  } catch (e) {
    t.category = prev;
    render();
    toast(e.message, true);
  } finally {
    state.pendingTags--;
  }
});

/* ---------- セルの手動編集（ダブルクリック） ---------- */

function startCellEdit(td) {
  const t = state.data?.threads.find((x) => x.id === td.dataset.id);
  if (!t) return;
  const field = td.dataset.field;
  const isDate = field === 'firstInAt' || field === 'deadlineAt' || field === 'nyukouAt' || field === 'orikomiAt';
  const cur = isDate ? fmtMD(t[field]) : String(t[field] || '');
  const width = Math.max(td.offsetWidth, isDate ? 96 : 140);
  state.editing = true;
  td.classList.add('editing');
  td.innerHTML = `<input class="cellinput" value="${esc(cur)}">`;
  const inp = td.querySelector('input');
  inp.style.width = `${width}px`;
  inp.focus();
  inp.select();
  let done = false;
  const close = () => {
    done = true;
    state.editing = false;
    td.classList.remove('editing');
    render();
  };
  const commit = () => {
    if (done) return;
    const raw = inp.value.trim();
    if (raw === cur) { close(); return; }
    let value = raw;
    if (isDate) {
      if (!raw) value = 0;
      else {
        const ms = parseMD(raw);
        if (ms == null) { toast('日付は 12/14 のように入力してください', true); inp.focus(); return; }
        value = ms;
      }
    }
    done = true;
    state.editing = false;
    const prev = t[field];
    t[field] = value;
    render();
    toast('セルを更新しました');
    api('/api/ledger-field', { method: 'POST', body: { id: t.id, field, value } })
      .catch((e) => { t[field] = prev; render(); toast(e.message, true); });
  };
  inp.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
    else if (ev.key === 'Escape') { ev.preventDefault(); close(); }
  });
  inp.addEventListener('blur', () => commit());
}

$('#tbody').addEventListener('dblclick', (ev) => {
  const td = ev.target.closest('td.edit');
  if (!td || state.editing || state.pendingTags) return;
  startCellEdit(td);
});

$('#btnAddRow').addEventListener('click', async () => {
  const btn = $('#btnAddRow');
  btn.disabled = true;
  try {
    await api('/api/ledger-row-add', { method: 'POST', body: {} });
    state.epoch++;
    while (state.fetching) await new Promise((r) => setTimeout(r, 50));
    await refresh();
    toast('行を追加しました。セルをダブルクリックで入力できます');
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('#btnSync').addEventListener('click', async () => {
  const btn = $('#btnSync');
  btn.textContent = '同期中…';
  btn.disabled = true;
  try {
    await api('/api/sync', { method: 'POST' });
    toast('同期しました');
    await refresh();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.textContent = '今すぐ同期';
    btn.disabled = false;
  }
});

/* ---------- settings modal ---------- */

function openSettings() {
  $('#overlay').hidden = false;
  loadSettings();
}

function closeSettings() {
  $('#overlay').hidden = true;
}

$('#btnSettings').addEventListener('click', openSettings);
$('#btnClose').addEventListener('click', closeSettings);
$('#overlay').addEventListener('click', (ev) => {
  if (ev.target === $('#overlay')) closeSettings();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && !$('#overlay').hidden) closeSettings();
});

async function loadSettings() {
  try {
    const s = await api('/api/settings');
    state.settings = s;
    $('#imapHost').value = s.imap.host || 'miura006.sakura.ne.jp';
    $('#imapPort').value = s.imap.port || 993;
    $('#imapUser').value = s.imap.user || 'p-1@sakura-ad.com';
    $('#imapPass').value = '';
    $('#imapPass').placeholder = s.imap.configured ? '保存済み（変更する場合のみ入力）' : 'パスワード';

    const imapDot = $('#imapDot');
    imapDot.className = 'statedot ' + (s.imap.connected ? 'ok' : s.imap.error ? 'err' : 'ng');
    if (s.imap.error) setMsg('#imapMsg', s.imap.error, 'err');
    else if (s.imap.configured) setMsg('#imapMsg', s.imap.connected ? '接続済み' : '設定済み（未接続）', s.imap.connected ? 'ok' : '');
    else setMsg('#imapMsg', '', '');

    const graph = s.graph;
    $('#teamsDot').className = 'statedot ' + (graph.connected ? 'ok' : graph.error ? 'err' : 'ng');
    $('#teamsConnected').hidden = !graph.connected;
    $('#teamsDisconnected').hidden = Boolean(graph.connected);
    if (graph.connected) {
      $('#teamsAccount').textContent = `${graph.account?.name || ''}（${graph.account?.username || ''}）でサインイン中`;
    }
    if (graph.error) setMsg('#teamsMsg', graph.error, 'err');
    else setMsg('#teamsMsg', '', '');

    if (!graph.connected) {
      try {
        const st = await api('/api/auth/status');
        if (st.error) setMsg('#teamsMsg', st.error, 'err');
      } catch {}
    }

    const alz = s.alinez || {};
    $('#alinezId').value = alz.id || '';
    $('#alinezPass').value = '';
    $('#alinezPass').placeholder = alz.configured ? '保存済み（変更する場合のみ入力）' : 'パスワード';
    $('#alinezDot').className = 'statedot ' + (alz.configured && !alz.error ? 'ok' : alz.error ? 'err' : 'ng');
    if (alz.error) setMsg('#alinezMsg', alz.error, 'err');
    else if (alz.configured) setMsg('#alinezMsg', `接続済み（発注 ${Number(alz.listed) || 0}件）`, 'ok');
    else setMsg('#alinezMsg', '', '');
  } catch (e) {
    toast(e.message, true);
  }
}

function setMsg(sel, text, cls) {
  const el = $(sel);
  el.textContent = text || '';
  el.className = 'mstatus' + (cls ? ' ' + cls : '');
}

$('#btnImapSave').addEventListener('click', async () => {
  const btn = $('#btnImapSave');
  const payload = {
    host: $('#imapHost').value.trim(),
    port: Number($('#imapPort').value) || 993,
    user: $('#imapUser').value.trim(),
    password: $('#imapPass').value
  };
  btn.disabled = true;
  setMsg('#imapMsg', '接続を確認しています…', '');
  try {
    await api('/api/imap', { method: 'POST', body: payload });
    setMsg('#imapMsg', '接続しました。同期を開始します。', 'ok');
    $('#imapPass').value = '';
    $('#imapDot').className = 'statedot ok';
    toast('メールに接続しました');
    setTimeout(refresh, 2500);
  } catch (e) {
    setMsg('#imapMsg', e.message, 'err');
    $('#imapDot').className = 'statedot err';
  } finally {
    btn.disabled = false;
  }
});

$('#btnTeamsAuth').addEventListener('click', () => {
  setMsg('#teamsMsg', 'ブラウザーでサインイン画面を開いています…', '');
  window.location.href = '/auth/start';
});

$('#btnAlinezSave').addEventListener('click', async () => {
  const btn = $('#btnAlinezSave');
  const payload = {
    id: $('#alinezId').value.trim(),
    password: $('#alinezPass').value
  };
  btn.disabled = true;
  setMsg('#alinezMsg', 'ログインを確認しています…', '');
  try {
    const r = await api('/api/alinez', { method: 'POST', body: payload });
    setMsg('#alinezMsg', `接続しました（発注 ${Number(r.total) || 0}件）。同期を開始します。`, 'ok');
    $('#alinezPass').value = '';
    $('#alinezPass').placeholder = '保存済み（変更する場合のみ入力）';
    $('#alinezDot').className = 'statedot ok';
    toast('AlineZ connect に接続しました');
    setTimeout(refresh, 2500);
  } catch (e) {
    setMsg('#alinezMsg', e.message, 'err');
    $('#alinezDot').className = 'statedot err';
  } finally {
    btn.disabled = false;
  }
});

/* ---------- boot ---------- */

refresh();
setInterval(refresh, 5000);

if (location.hash === '#settings') {
  openSettings();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
