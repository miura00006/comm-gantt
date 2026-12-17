import { normalizeSubject, sha1, isSameLocalDay } from './util.mjs';
import { parseWorkItems, teamsCategoryOf, isOwnSideSender } from './teams-work.mjs';

// Teamsチャット名「【DTP】サクラセッケイ⇆ジョイパック」から相手企業名を取り出す（折返し欄用）
export function teamsCompanyOf(chatName) {
  const name = String(chatName || '').replace(/【[^】]*】/g, '').trim();
  const sides = name.split(/[⇆⇔↔]/).map((s) => s.trim()).filter(Boolean);
  const other = sides.find((s) => !/サクラ/.test(s)) || '';
  return other
    .replace(/[（(].*?[)）]/g, '')
    .replace(/[０-９0-9]+$/g, '')
    .replace(/(様|さん)$/g, '')
    .trim();
}

// 件名から種類を判定（校了 → 修正 → 入稿 → 新規 の優先順）
const CATEGORY_RULES = [
  ['校了', /校了/],
  ['修正', /修正|訂正|差替|差し替え|直し|変更依頼|再作成|リテイク/],
  ['入稿', /入稿/],
  ['新規', /新規|制作依頼|作成依頼|ご発注|発注/]
];

export function categoryOf(subject) {
  const s = String(subject || '');
  if (!s) return '';
  for (const [name, re] of CATEGORY_RULES) if (re.test(s)) return name;
  return 'その他';
}

// スレッド統合用キー: 件名末尾の「新規の件」「修正依頼」「訂正の件」等を落として同一案件をまとめる
const CAT_SUFFIX_RE = /(?:[\s\u3000]*(?:新規|修正|訂正|入稿|校了|再送)(?:の件|のご依頼|ご依頼|依頼|連絡|完了|データ|分)?)+$/;

function workKeyOf(subject) {
  const base = normalizeSubject(subject);
  const stripped = base.replace(CAT_SUFFIX_RE, '').replace(/[\s\u3000]+/g, ' ').trim();
  return stripped || base;
}

// 台帳用の項目を件名から推定する
const halfDigits = (s) => String(s || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

// 範囲の終端（例 7019）を開始トークンに当てはめる
function tokenWithEnd(token, endDigits) {
  const m = String(token).match(/^(\d+)(?:-(\d+))?$/);
  if (!m) return token;
  if (endDigits.length >= 10) return endDigits;
  if (m[2] != null && endDigits.length <= 3) return `${m[1]}-${endDigits}`;
  if (endDigits.length > m[1].length) return endDigits;
  return m[1].slice(0, m[1].length - endDigits.length) + endDigits;
}

function expandTokenRange(fromToken, endDigits) {
  const toToken = tokenWithEnd(fromToken, endDigits);
  const a = String(fromToken).split('-');
  const b = String(toToken).split('-');
  const aNum = Number(a[0]);
  const bNum = Number(b[0]);
  const aSub = a.length > 1 ? Number(a[1]) : null;
  const bSub = b.length > 1 ? Number(b[1]) : null;
  const out = [];
  if (aNum === bNum && aSub != null && bSub != null && bSub >= aSub) {
    const width = a[1].length;
    for (let i = aSub; i <= bSub && out.length < 200; i++) out.push(`${a[0]}-${String(i).padStart(width, '0')}`);
  } else if (aSub == null && bSub == null && bNum >= aNum) {
    const width = a[0].length;
    for (let i = aNum; i <= bNum && out.length < 200; i++) out.push(String(i).padStart(width, '0'));
  } else {
    out.push(fromToken, toToken);
  }
  return out;
}

// 「2612057016～7019」「2612030462.0463.0464」「26-1～52」「1～6」を個別の台帳Noに展開する
export function expandLedgerNos(subjects) {
  const found = new Set();
  const list = [];
  const push = (v) => { if (v && !found.has(v)) { found.add(v); list.push(v); } };
  for (const raw of subjects) {
    let sawRange = false;
    const s = halfDigits(raw).replace(/[~〜]/g, '～');
    const re = /(?<!\d)(?:(2[3-9]\d{8})(?:-(\d{1,3}))?|(\d{2,4}-\d{1,3}))((?:\s*[～.．,，、]\s*\d{1,10})*)/g;
    let m;
    while ((m = re.exec(s))) {
      const full = m[1];
      if (!full && !m[4]) continue; // 日付などの単独「26-1」は対象外
      let token = full ? full + (m[2] ? `-${m[2]}` : '') : m[3];
      push(token);
      const tre = /([～.．,，、])\s*(\d{1,10})/g;
      let tm;
      while ((tm = tre.exec(m[4] || ''))) {
        if (tm[1] === '～') {
          sawRange = true;
          for (const t of expandTokenRange(token, tm[2])) push(t);
          token = tokenWithEnd(token, tm[2]);
        } else {
          token = tokenWithEnd(token, tm[2]);
          push(token);
        }
      }
    }
    if (!sawRange) {
      // 10桁や「26-1」形式が無い件名でも「001～005」なら展開する
      const bare = /(?<!\d)(\d{1,4})\s*～\s*(\d{1,4})(?!\d)/g;
      let bm;
      while ((bm = bare.exec(s))) {
        const a = Number(bm[1]);
        const b = Number(bm[2]);
        if (b >= a && b - a <= 200) {
          for (let i = a; i <= b; i++) push(String(i).padStart(bm[1].length, '0'));
        }
      }
    }
  }
  return list;
}

const LEDGER_NO_RE = /(?:OK\s*)?(?<!\d)(2[3-9]\d{8})((?:[.．～~・,，\-ー−―‐]\d{1,4})*)(?!\d)/i;
const CONTENT_RE = /(設置機種案内POP|機種POP|ポスターデザイン|ポスター[（(]デザイン[）)]|ポスター|POPデザイン|Webデザイン[（(]その他[）)]|Webデザイン|DMデザイン|DM|バナー|チラシ|台紙|ラベル|POP)/;
const SIZE_RE = /([WH]\s*\d+\s*[×xX*]\s*[WH]?\s*\d+(?:\s*mm)?(?:\s*内)?)|(?<![A-Za-z0-9])([AB]\d)(?![0-9A-Za-z])|(\d{2,4}\s*[×xX*]\s*\d{2,4})/;

function ledgerFields(subject) {
  const s = halfDigits(String(subject || ''));
  const no = s.match(LEDGER_NO_RE);
  const contentMatch = s.match(CONTENT_RE);
  const size = s.match(SIZE_RE);
  let store = ` ${s} `
    .replace(/【[^】]*】/g, ' ')
    .replace(/\b(?:re|fwd|fw)\s*[:：]/gi, ' ')
    .replace(/(?<!\d)\d{1,2}\s*\/\s*\d{1,2}(?:\s*\([^)]*\))?(?:\s*納品)?/g, ' ')
    .replace(/納品/g, ' ')
    .replace(/(?:OK\s*)?(?<!\d)(2[3-9]\d{8})((?:[.．～~・,，\-ー−―‐]\d{1,4})*)(?!\d)/gi, ' ')
    .replace(/(?<!\d)\d{1,4}\s*[-ー−―‐]\s*\d{1,3}\s*[～~〜]\s*\d{1,3}(?!\d)/g, ' ')
    .replace(/(?<!\d)\d{1,4}\s*[～~〜]\s*\d{1,4}(?!\d)/g, ' ')
    .replace(/[WH]\s*\d+\s*[×xX*]\s*[WH]?\s*\d+(?:\s*mm)?(?:\s*内)?/gi, ' ')
    .replace(/\d{2,4}\s*[×xX*＊]\s*\d{2,4}/g, ' ')
    .replace(/(?<![A-Za-z0-9])[AB]\d(?![0-9A-Za-z])/g, ' ')
    .replace(/設置機種案内POP|機種POP|ポスターデザイン|ポスター[（(]デザイン[）)]|ポスター|POPデザイン|Webデザイン[（(]その他[）)]|Webデザイン|DMデザイン|DM|バナー|チラシ|POP/g, ' ')
    .replace(/\d+\s*(?:種類|種|件|枚)/g, ' ')
    .replace(/新規|修正|訂正|入稿|校了|再送|急ぎ|早急|希望|依頼分|依頼書?|確認|制作分|作業分|について|送付|データ|素材|最終|終了|本日|お願い申し上げます|お願い|ご確認|宜しく|様|御中/g, ' ')
    .replace(/の件/g, ' ')
    .replace(/(^|\s)の(\s|$)/g, ' ')
    .replace(/[()（）\[\]「」『』:：\-–—~～.。,，・|｜]/g, ' ')
    .replace(/(?:^|\s)\d{1,4}(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^[\d\s]*$/.test(store)) store = '';
  if (store.length > 24) store = store.slice(0, 24).trim();
  const content = contentMatch ? contentMatch[1]
    .replace(/ポスター[（(]デザイン[）)]/g, 'ポスターデザイン')
    .replace(/[（(]その他[）)]/g, '') : '';
  return {
    ledgerNo: no ? no[1] + (no[2] || '') : '',
    storeName: store,
    content,
    paperSize: size ? (size[1] || size[2] || size[3] || '').replace(/\s+/g, '') : ''
  };
}


function directionOf(event) {
  return event.folder === 'sent' || event.dir === 'out' ? 'out' : 'in';
}

function buildThreadBase(id, source, account, accountLabel) {
  return {
    id,
    source,
    account,
    accountLabel,
    events: []
  };
}

function finalizeThread(thread, now, doneFlags) {
  const events = thread.events.sort((a, b) => a.time - b.time);
  const ins = events.filter((e) => e.dir === 'in');
  const outs = events.filter((e) => e.dir === 'out');
  const last = events[events.length - 1];
  const lastIn = ins[ins.length - 1];
  const lastOut = outs[outs.length - 1];
  const inboundBulk = ins.length > 0 && ins.every((e) => e.bulk);
  const isBulk = outs.length === 0 && inboundBulk;
  const done = Boolean(doneFlags[thread.id]);

  let status;
  if (done) status = 'done';
  else if (!last) status = 'waiting';
  else if (last.dir === 'in') status = 'waiting';
  else status = outs.length ? 'replied' : 'waiting';

  const waitingHours = status === 'waiting' && lastIn ? Math.max(0, (now - lastIn.time) / 3_600_000) : 0;

  const latestSubjectEvent = [...events].reverse().find((e) => e.subject);
  const title = thread.title || (latestSubjectEvent ? normalizeSubject(latestSubjectEvent.subject) : '(件名なし)');
  const latestInSubject = [...events].reverse().find((e) => e.dir === 'in' && e.subject);
  let category;
  if (thread.source === 'teams') {
    // Teamsは受信メッセージの文面（案件コードを除いた依頼文）から種類を推定
    // 状態は6項目: 新規依頼／新規送信済み／修正依頼／修正送信済み／入稿依頼／入稿送信済み
    // 最後のやり取りが受信（先方からの依頼）なら「依頼」、送信（こちらから返信）なら「送信済み」
    const cat = [...ins].reverse().map((e) => teamsCategoryOf(e.intent || '')).find((c) => c);
    const base = cat === '修正' ? '修正' : (cat === '入稿' || cat === '校了') ? '入稿' : '新規';
    const sent = Boolean(last && last.dir === 'out');
    category = base + (sent ? '送信済み' : '依頼');
  } else {
    category = [...ins].reverse().map((e) => categoryOf(e.subject || '')).find((c) => c && c !== 'その他')
      || categoryOf(latestInSubject?.subject || latestSubjectEvent?.subject || title);
  }
  // こちらから送信済み（最後のやり取りが送信）なら「…完了メール送信済み」へ自動で進める（メールのみ）
  if (thread.source === 'mail' && ['新規', '修正', '入稿'].includes(category) && last && last.dir === 'out') {
    category += '完了メール送信済み';
  }
  const ledger = { ledgerNo: '', storeName: '', content: '', paperSize: '' };
  let ledgerNos = [];
  if (thread.source === 'teams') {
    const w = thread.work || {};
    ledger.ledgerNo = w.code || '';
    ledger.storeName = w.store || '';
    ledger.content = w.type ? `${w.type}／${w.detail || ''}` : '';
  } else {
    const subjectSources = [...ins].reverse().map((e) => e.subject || '');
    if (!subjectSources.length && latestSubjectEvent) subjectSources.push(latestSubjectEvent.subject);
    for (const subj of subjectSources) {
      const lf = ledgerFields(subj);
      for (const k of Object.keys(ledger)) if (!ledger[k] && lf[k]) ledger[k] = lf[k];
    }
    const nos = expandLedgerNos(subjectSources.filter(Boolean));
    if (nos.length >= 2) ledgerNos = nos;
  }
  const firstIn = ins[0] || events[0];
  const nyukou = events.find((e) => e.subject && /入稿/.test(e.subject));
  // 本文から拾った折込日（最新の受信メールを優先）
  const orikomiIn = [...ins].reverse().find((e) => e.orikomiAt > 0);

  let counterpart = thread.counterpart || '';
  if (thread.source === 'teams') {
    // 営業担当＝直近の受信（依頼）メッセージの送信者。受信が無い案件は空欄（手動で編集可）
    counterpart = [...ins].reverse().find((e) => e.from)?.from || '';
  } else if (!counterpart) {
    const inWithName = [...ins].reverse().find((e) => e.from);
    if (inWithName) counterpart = inWithName.from;
    else {
      const outTo = [...outs].reverse().find((e) => e.to);
      if (outTo) counterpart = outTo.to;
    }
  }

  return {
    id: thread.id,
    source: thread.source,
    account: thread.account,
    accountLabel: thread.accountLabel,
    title,
    counterpart,
    category,
    ledgerNo: ledger.ledgerNo || '',
    ledgerNos,
    // p-1宛のメールはアーバンからの依頼なので折返しはアーバン、Teamsは相手企業名（ジョイパック等）
    callback: thread.source === 'mail' && thread.account === 'p-1@sakura-ad.com'
      ? 'アーバン'
      : thread.source === 'teams' ? teamsCompanyOf(thread.chatName) : '',
    officeName: '',
    storeName: ledger.storeName || '',
    contentType: ledger.content || '',
    paperSize: ledger.paperSize || '',
    creator: '',
    other: '',
    firstInAt: firstIn ? firstIn.time : 0,
    nyukouAt: nyukou ? nyukou.time : 0,
    // 手動編集値があれば server.mjs 側で上書きされる（手動優先）
    orikomiAt: orikomiIn ? orikomiIn.orikomiAt : 0,
    events: events.slice(-60),
    lastAt: last ? last.time : 0,
    lastInAt: lastIn ? lastIn.time : 0,
    lastOutAt: lastOut ? lastOut.time : 0,
    lastDir: last ? last.dir : '',
    status,
    waitingHours,
    done,
    isBulk,
    totalIn: ins.length,
    totalOut: outs.length,
    unread: ins.some((e) => e.unread),
    chatId: thread.chatId || '',
    chatName: thread.chatName || '',
    // Teams案件の納品日（案件コードのYYYYMMDD）と種別
    dueAt: thread.work?.dueAt || 0,
    workType: thread.work?.type || '',
    webLink: thread.webLink || last?.webLink || '',
    members: thread.members || []
  };
}

export function composeThreads({ imapEvents, graphMailEvents, teamEvents, doneFlags = {}, now = Date.now() }) {
  const mailThreads = new Map();
  const allMail = [...imapEvents, ...graphMailEvents];

  for (const e of allMail) {
    const key = `${e.account}|${e.convKey || workKeyOf(e.topic || e.subject)}`;
    const id = `m:${sha1(key)}`;
    let thread = mailThreads.get(id);
    if (!thread) {
      thread = buildThreadBase(id, 'mail', e.account, e.accountLabel || e.account);
      thread.convKey = key;
      mailThreads.set(id, thread);
    }
    thread.events.push({
      id: e.id,
      dir: directionOf(e),
      time: e.time,
      from: e.fromName || '',
      to: e.toName || '',
      subject: e.subject,
      preview: e.preview || '',
      orikomiAt: Number(e.orikomiAt) || 0,
      bulk: Boolean(e.bulk),
      unread: Boolean(e.unread),
      webLink: e.webLink || ''
    });
  }

  // Teams: 1チャットではなく「案件コード＋拠点＋種別＋内容」ごとに1行へ分ける
  // （例: w20261215桐生／POP／1222レイアウト）。案件コードを含まない雑談等は行にしない。
  const teamThreads = new Map();
  for (const e of teamEvents) {
    const items = parseWorkItems(e.preview || '');
    if (!items.length) continue;
    for (const it of items) {
      const key = `${e.chatId}|${it.key}`;
      const id = `t:${sha1(key)}`;
      let thread = teamThreads.get(id);
      if (!thread) {
        thread = buildThreadBase(id, 'teams', 'teams', 'Teams');
        thread.title = `${it.store}／${it.type}／${it.detail}`;
        thread.chatId = e.chatId;
        thread.chatName = e.chatName || '';
        thread.counterpart = (e.members || []).join('、');
        thread.members = e.members || [];
        thread.work = { code: it.code, store: it.store, type: it.type, detail: it.detail, dueAt: it.dueAt };
        teamThreads.set(id, thread);
      }
      if (e.chatName) thread.chatName = e.chatName;
      thread.work = {
        code: it.code, store: it.store, type: it.type, detail: it.detail, dueAt: it.dueAt
      };
      // 既存データでも社内メンバー（dir='in'で保存済み）を送信側として扱い直す
      const eDir = e.dir === 'out' || isOwnSideSender(e.from) ? 'out' : 'in';
      thread.events.push({
        id: `${e.id}:${it.key}`,
        dir: eDir,
        time: e.time,
        from: e.from || '',
        preview: e.preview || '',
        intent: eDir === 'in' ? it.intent || '' : '',
        bulk: false,
        unread: false
      });
    }
  }

  const threads = [
    ...[...mailThreads.values()].map((t) => finalizeThread(t, now, doneFlags)),
    ...[...teamThreads.values()].map((t) => finalizeThread(t, now, doneFlags))
  ];

  const active = threads.filter((t) => !t.isBulk);

  const waiting = active.filter((t) => t.status === 'waiting');
  const over24 = waiting.filter((t) => t.waitingHours >= 24);
  const longest = waiting.reduce((max, t) => Math.max(max, t.waitingHours), 0);

  let todayIn = 0;
  let todayOut = 0;
  const responseSamples = [];
  const recentCutoff = now - 7 * 864e5;

  for (const t of active) {
    for (const e of t.events) {
      if (isSameLocalDay(e.time, now)) {
        if (e.dir === 'in') todayIn++;
        else todayOut++;
      }
    }
    if (t.source === 'mail' || t.source === 'teams') {
      let openIn = null;
      for (const e of t.events) {
        if (e.dir === 'in') {
          if (openIn == null) openIn = e.time;
        } else if (e.dir === 'out' && openIn != null) {
          if (e.time >= recentCutoff) responseSamples.push(e.time - openIn);
          openIn = null;
        }
      }
    }
  }

  const avgResponseHours = responseSamples.length
    ? responseSamples.reduce((a, b) => a + b, 0) / responseSamples.length / 3_600_000
    : null;

  const bulkEventCount = threads
    .filter((t) => t.isBulk)
    .reduce((sum, t) => sum + t.totalIn, 0);

  threads.sort((a, b) => {
    const rank = (t) => (t.status === 'waiting' ? 0 : t.status === 'done' ? 2 : 1);
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (a.status === 'waiting' && b.status === 'waiting') return b.waitingHours - a.waitingHours;
    return b.lastAt - a.lastAt;
  });

  const accounts = new Map();
  for (const t of threads) {
    if (t.isBulk) continue;
    if (t.source === 'teams') accounts.set('teams', { id: 'teams', label: 'Teams', type: 'teams' });
    else if (t.account) accounts.set(t.account, { id: t.account, label: t.accountLabel || t.account, type: 'mail' });
  }

  // 台帳Noが「001～005」のように範囲なら、まとめず1件ずつの行に分ける
  const finalThreads = [];
  for (const t of threads) {
    const nos = t.ledgerNos || [];
    delete t.ledgerNos;
    if (nos.length < 2) { finalThreads.push(t); continue; }
    for (const no of nos) {
      finalThreads.push({ ...t, id: `${t.id}#${no}`, ledgerNo: no, events: [] });
    }
  }

  return {
    threads: finalThreads,
    stats: {
      waitingCount: waiting.length,
      over24h: over24.length,
      longestHours: Math.round(longest * 10) / 10,
      todayIn,
      todayOut,
      avgResponseHours: avgResponseHours == null ? null : Math.round(avgResponseHours * 10) / 10,
      bulkEventCount
    },
    accounts: [...accounts.values()]
  };
}
