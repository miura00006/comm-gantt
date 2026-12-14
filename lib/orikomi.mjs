// メール本文のデコードと「折込日」の自動抽出

function toHalf(s) {
  return String(s || '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ');
}

function tryDecode(buf, label) {
  try {
    return new TextDecoder(label, { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

// 文字コードの自己申告が当てにならないメールがあるため、
// エスケープシーケンス → charset → UTF-8 → その他の順で判定する
export function decodeBytes(buf, charset) {
  if (!buf || !Buffer.isBuffer(buf) || !buf.length) return '';
  if (buf.includes(Buffer.from([0x1b, 0x24, 0x42])) || buf.includes(Buffer.from([0x1b, 0x24, 0x40]))) {
    const t = tryDecode(buf, 'iso-2022-jp');
    if (t != null) return t;
  }
  const cs = String(charset || '').toLowerCase().replace(/^"|"$/g, '');
  if (cs && cs !== 'utf-8' && cs !== 'utf8' && cs !== 'us-ascii' && cs !== 'ascii') {
    const t = tryDecode(buf, cs === 'iso2022jp' ? 'iso-2022-jp' : cs);
    if (t != null) return t;
  }
  const utf8 = tryDecode(buf, 'utf-8');
  if (utf8 != null) return utf8;
  for (const label of ['shift_jis', 'euc-jp']) {
    const t = tryDecode(buf, label);
    if (t != null) return t;
  }
  return buf.toString('utf8');
}

function nearestYear(mo, d, baseMs) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
  const base = new Date(baseMs);
  let best = 0;
  let bestDiff = Infinity;
  for (const y of [base.getFullYear() - 1, base.getFullYear(), base.getFullYear() + 1]) {
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) continue;
    const diff = Math.abs(dt.getTime() - baseMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = dt.getTime();
    }
  }
  return best;
}

// 「●折込日（納品日）：12/2」「‣折込日(納品日):１２月１１日」などから日付を取る
export function parseOrikomiDate(text, baseMs = Date.now()) {
  if (!text) return 0;
  const s = toHalf(String(text).replace(/\r\n?/g, '\n'));
  const words = ['折込日', '折り込日', '折込み日'];
  for (const word of words) {
    let idx = s.indexOf(word);
    while (idx !== -1) {
      const seg = s.slice(idx, idx + 80);
      const m = seg.match(/(?:(\d{1,2})\s*[\/／.．]\s*(\d{1,2})(?!\d)|(\d{1,2})\s*月\s*(\d{1,2})\s*日)/);
      if (m) {
        const mo = Number(m[1] || m[3]);
        const d = Number(m[2] || m[4]);
        const t = nearestYear(mo, d, baseMs);
        if (t) return t;
      }
      idx = s.indexOf(word, idx + word.length);
    }
  }
  return 0;
}
