'use strict';

const $ = (sel) => document.querySelector(sel);

const CAT_SLUG = { 新規: 'new', 修正: 'fix', 入稿: 'nyuko', 校了: 'koryo', その他: 'other' };

// クリックで巡回する状態（種類の色は先頭の系統で決める）
const CYCLES = {
  新規: ['新規', '新規制作中', '新規完了', '新規完了メール送信済み'],
  修正: ['修正', '修正制作中', '修正完了', '修正完了メール送信済み'],
  入稿: ['入稿', '入稿中', '入稿完了', '入稿完了メール送信済み']
};
const baseOf = (s) => String(s || '').replace(/(完了メール送信済み|制作中|完了|中)$/, '') || String(s || '');

const state = {
  data: null,
  search: '',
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
    t.ledgerNo, t.storeName, t.contentType, t.paperSize,
    t.counterpart, t.title, t.category, t.accountLabel, t.callback, t.chatName
  ].join(' ').toLowerCase();
  return hay.includes(q);
}

function ledgerRows() {
  const data = state.data;
  if (!data) return [];
  const q = state.search.trim().toLowerCase();
  const list = data.threads.filter((t) => {
    // 手動で追加した行は日付に関係なくずっと表示
    if (t.source === 'manual') return !q || matchHay(t, q);
    if (t.source === 'teams') {
      if (!isTeamsVisible(t)) return false;
      return !q || matchHay(t, q);
    }
    if (t.source !== 'mail' || t.isBulk) return false;
    if (!isRecentThread(t)) return false;
    return !q || matchHay(t, q);
  });
  return list.sort((a, b) =>
    (b.firstInAt || b.lastAt) - (a.firstInAt || a.lastAt) || b.lastAt - a.lastAt);
}

function render() {
  if (!state.data) return;
  const data = state.data;
  const all = data.threads.filter((t) => t.source === 'mail' && !t.isBulk);
  const recent = all.filter(isRecentThread);
  const teamsVisible = data.threads.filter((t) => t.source === 'teams' && isTeamsVisible(t));
  const teamsCount = teamsVisible.length;
  const waiting = [
    ...recent.filter((t) => t.status === 'waiting'),
    ...teamsVisible.filter((t) => t.status === 'waiting')
  ];
  const over24 = waiting.filter((t) => t.waitingHours >= 24).length;

  $('#syncInfo').textContent = `最終同期 ${fmtClock(data.sync?.lastSync)}`;

  const imap = data.sync?.imap || {};
  const graph = data.sync?.graph || {};
  const dot = (on, label, err) =>
    `<span><i class="dot ${on ? 'ok' : err ? 'err' : 'ng'}"></i>${label}</span>`;
  $('#connInfo').innerHTML = `${dot(imap.connected, 'p-1', imap.error)}${dot(graph.connected, 'Teams', graph.error)}`;

  $('#metaLine').innerHTML =
    `過去7日 ${recent.length}件（履歴 全 ${all.length}件） ・ <b>未返信 ${waiting.length}件</b>（24時間超 ${over24}件）` +
    ` ・ 本日受信 ${data.stats?.todayIn ?? 0}件 ・ 本日返信 ${data.stats?.todayOut ?? 0}件` +
    (teamsCount ? ` ・ Teams ${teamsCount}件` : '');

  const list = ledgerRows();
  const tbody = $('#tbody');
  if (!list.length) {
    const msg = state.search.trim()
      ? '過去7日分のメール・Teams案件で該当する案件がありません。検索語を変えてみてください。'
      : all.length
        ? '過去7日分のメール・Teams案件はありません。それより古い分は表示しません。'
        : 'まだデータがありません。右上の「接続設定」からメール（IMAP）を接続してください。';
    tbody.innerHTML = `<tr class="empty-row"><td colspan="12">${esc(msg)}</td></tr>`;
    $('#footInfo').textContent = '—';
    return;
  }

  tbody.innerHTML = list.map((t) => {
    const isManual = t.source === 'manual';
    const wait = !isManual && t.status === 'waiting';
    const stateCls = isManual ? 'manual' : wait ? 'wait' : t.status === 'done' ? 'done' : 'replied';
    const stateText = isManual ? '手動'
      : wait ? `未返信 ${fmtDur((t.waitingHours || 0) * 3600e3)}`
      : t.status === 'done' ? '完了' : '返信済み';
    const base = baseOf(t.category);
    const clickable = Boolean(CYCLES[base]) || (isManual && !t.category);
    const tag = t.category
      ? `<span class="tag ${CAT_SLUG[base] || 'other'}${clickable ? ' click' : ''}" ` +
        `data-id="${esc(t.id)}" title="${clickable ? 'クリックで次の状態へ（Shift+クリックで戻る）' : ''}">${esc(t.category)}</span>`
      : isManual
        ? `<span class="tag other click" data-id="${esc(t.id)}" title="クリックで「新規」から設定">＋種類</span>`
        : '';
    const titleAttr = esc(t.chatName ? `${t.title || ''}（${t.chatName}）` : (t.title || ''));
    const cell = (field, text, cls, tip) =>
      `<td class="${cls ? cls + ' ' : ''}edit" data-id="${esc(t.id)}" data-field="${field}"` +
      `${tip !== undefined ? ` title="${esc(tip)}"` : ''}>${esc(text)}</td>`;
    return `
      <tr title="${titleAttr}">
        ${cell('ledgerNo', t.ledgerNo, 'l no')}
        ${cell('firstInAt', fmtMD(t.firstInAt), '', 'ダブルクリックで編集')}
        ${cell('nyukouAt', fmtMD(t.nyukouAt), '', 'ダブルクリックで編集')}
        ${cell('orikomiAt', fmtMD(t.orikomiAt), '', 'ダブルクリックで編集')}
        ${cell('callback', t.callback || '', '', 'ダブルクリックで編集')}
        ${cell('storeName', t.storeName, 'l', t.storeName)}
        ${cell('counterpart', t.counterpart, 'l', t.counterpart)}
        ${cell('contentType', t.contentType, 'l', t.contentType)}
        ${cell('paperSize', t.paperSize, 'l', t.paperSize)}
        <td>${tag}</td>
        <td class="state ${stateCls}">${esc(stateText)}</td>
        <td class="delcell"><button class="rowdel" data-id="${esc(t.id)}" title="この行を削除">×</button></td>
      </tr>`;
  }).join('');

  const manualCount = list.filter((t) => t.source === 'manual').length;
  const listTeams = list.filter((t) => t.source === 'teams').length;
  const extra = [
    manualCount ? `手動 ${manualCount}件` : '',
    listTeams ? `Teams ${listTeams}件` : ''
  ].filter(Boolean).join('・');
  $('#footInfo').textContent =
    `表示 ${list.length}件${extra ? `（うち${extra}）` : ''} / 過去7日 ${recent.length}件 ・ 自動更新：IMAP 60秒 / Outlook 90秒 ・ セルはダブルクリックで編集、右端の×で削除（このPC内のみ）`;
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

$('#tbody').addEventListener('click', async (ev) => {
  // 行の削除（右端の×）
  const del = ev.target.closest('.rowdel');
  if (del) {
    const id = del.dataset.id;
    const t = state.data?.threads.find((x) => x.id === id);
    if (!t) return;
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

  const el = ev.target.closest('.tag.click');
  if (!el || state.pendingTags) return;
  const t = state.data?.threads.find((x) => x.id === el.dataset.id);
  if (!t) return;
  const list = CYCLES[baseOf(t.category)];
  let next;
  if (list) {
    const i = list.indexOf(t.category);
    next = list[(i + (ev.shiftKey ? list.length - 1 : 1)) % list.length];
  } else if (t.source === 'manual' && !t.category) {
    // 手動行の「＋種類」：クリックで「新規」から設定開始
    next = ev.shiftKey ? '校了' : '新規';
  } else {
    return;
  }
  const prev = t.category;
  // 先に画面へ反映し、保存は背後で行う
  state.pendingTags++;
  state.epoch++;
  t.category = next;
  render();
  toast(`種類を「${next}」にしました`);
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
  const isDate = field === 'firstInAt' || field === 'nyukouAt' || field === 'orikomiAt';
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

/* ---------- boot ---------- */

refresh();
setInterval(refresh, 5000);

if (location.hash === '#settings') {
  openSettings();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
