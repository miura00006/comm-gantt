// Teams のチャットメッセージから制作案件（例: w20261215桐生／POP／1222レイアウト）を拾う。
// 案件コード = 依頼者イニシャル1文字 + 納品日(YYYYMMDD) + 拠点名 + ／ + 種別 + ／ + 内容
// 1通に複数案件が並ぶことがあり、下の行の「修正をお願いいたします」等が直前の案件群に掛かる。

// 同じサクラ社内のメンバー（先方ではなく「送信側」）。発言を先方の依頼と誤認しないため
const OWN_SIDE_SENDERS = new Set(['周 媛媛', '葛 琦']);
export function isOwnSideSender(name) {
  return OWN_SIDE_SENDERS.has(String(name || '').trim());
}

const toHalf = (s) => String(s || '')
  .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
  .replace(/　/g, ' ');

const CODE_RE = /(?<![A-Za-z0-9])([A-Za-z])(20\d{6})(?=[^\s／/])/g;
const SLASH = /[／/]/;
const CLOSERS = new Set(['」', '』']);

function parseItemAt(s, m) {
  const letter = m[1].toLowerCase();
  const date = m[2];
  const start = m.index;
  const afterCode = m.index + m[0].length;

  // 拠点名：コード直後〜最初の ／
  let slash1 = -1;
  for (let i = afterCode; i < s.length && i < afterCode + 40; i++) {
    if (SLASH.test(s[i])) { slash1 = i; break; }
    if (s[i] === '\n') break;
  }
  if (slash1 < 0) return null;
  const store = s.slice(afterCode, slash1).replace(/^[「『（(\s]+/, '').trim();
  if (!store || store.length > 20) return null;

  // 種別：／〜次の ／
  let slash2 = -1;
  for (let i = slash1 + 1; i < s.length && i < slash1 + 26; i++) {
    if (SLASH.test(s[i])) { slash2 = i; break; }
    if (s[i] === '\n' || s[i] === ' ') break;
  }
  if (slash2 < 0) return null;
  const type = s.slice(slash1 + 1, slash2).trim();
  if (!type) return null;

  // 内容：次の ／ の後〜空白または「対応無し」等が続く閉じ括弧の手前まで
  let end = slash2 + 1;
  while (end < s.length) {
    const ch = s[end];
    if (ch === '\n' || ch === ' ' || ch === '\t') break;
    if (CLOSERS.has(ch)) {
      const next = s[end + 1] || '';
      if (!next || next === ' ' || next === '\n' || next === '\t') {
        end++; // 内容の一部（例: 制作物依頼書「…」）
        break;
      }
      break; // 「w2026…」の案件は… のような引用の閉じ
    }
    end++;
  }
  const detail = s.slice(slash2 + 1, end).replace(/^[「『]+/, '').trim();
  if (!detail) return null;

  const y = Number(date.slice(0, 4));
  const mo = Number(date.slice(4, 6));
  const da = Number(date.slice(6, 8));
  let dueAt = 0;
  if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
    const d = new Date(y, mo - 1, da);
    if (d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da) dueAt = d.getTime();
  }
  return {
    item: { code: letter + date, letter, date, dueAt, store, type, detail, intent: '' },
    start,
    end
  };
}

function parseLine(line, out) {
  // 1行に複数案件が並ぶことがあるので、見つかった案件の間の文章も回収する
  const gaps = [];
  let pos = 0;
  CODE_RE.lastIndex = 0;
  let m;
  while ((m = CODE_RE.exec(line))) {
    const parsed = parseItemAt(line, m);
    if (!parsed) continue;
    if (parsed.start > pos) gaps.push(line.slice(pos, parsed.start));
    out.push(parsed.item);
    pos = parsed.end;
    CODE_RE.lastIndex = parsed.end;
  }
  if (pos < line.length) gaps.push(line.slice(pos));
  return gaps.join(' ');
}

export function parseWorkItems(text) {
  const s = toHalf(String(text || '').replace(/\r\n?/g, '\n'));
  const blocks = s.split(/\n[ \t]*\n+/);
  const items = [];
  const seen = new Set();
  const orphanTexts = [];
  for (const block of blocks) {
    const found = [];
    const gapTexts = [];
    for (const line of block.split('\n')) {
      if (!line.trim()) continue;
      const gaps = parseLine(line, found);
      if (gaps.trim()) gapTexts.push(gaps.trim());
    }
    if (!found.length) {
      if (gapTexts.length) orphanTexts.push(gapTexts.join(' '));
      continue;
    }
    const intent = gapTexts.join(' ');
    for (const it of found) {
      it.intent = intent;
      const key = `${it.code}|${it.store}|${it.type}|${it.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...it, key });
    }
  }
  // 案件だけの行が空行で区切られ、依頼文が最後の段落にまとめて書かれることがある
  const fallback = orphanTexts.join(' ');
  for (const it of items) if (!it.intent) it.intent = fallback;
  return items;
}

// 受信メッセージの文面から種類を推定（上から優先）。分からない文面は ''（呼び出し側で過去の受信へ遡る）
export function teamsCategoryOf(text) {
  const s = toHalf(String(text || ''));
  if (!s) return '';
  if (/対応無し|対応なし|取り消し|キャンセル|中止/.test(s)) return 'その他';
  if (/修正|訂正|差し替え|差替|直し|変更依頼|リテイク/.test(s)) return '修正';
  if (/入稿/.test(s)) return '入稿';
  if (/確認取れました|校了/.test(s)) return '校了';
  if (/新規|制作依頼|作成依頼|発注/.test(s)) return '新規';
  return '';
}

export function dueDateOfCode(code) {
  const d = toHalf(String(code || '')).match(/(20\d{6})/);
  if (!d) return 0;
  const raw = d[1];
  const y = Number(raw.slice(0, 4));
  const mo = Number(raw.slice(4, 6));
  const da = Number(raw.slice(6, 8));
  const dt = new Date(y, mo - 1, da);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== da) return 0;
  return dt.getTime();
}
