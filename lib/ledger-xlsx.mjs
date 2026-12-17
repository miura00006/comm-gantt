// 制作台帳の Excel(.xlsx) を依存ライブラリなしで生成する。
// 無圧縮(store)の簡易ZIP + 最小構成のOOXML（inlineStr / 固定ヘッダ行 / 状態別の行色）。

export const LEDGER_HEAD = ['台帳No', '依頼日', '拠点', '営業担当', '制作内容', '状態', '制作者', 'その他', '件名統合'];
const COL_W = [15, 12, 16, 12, 46, 14, 14, 30, 50];
const CENTER_COLS = new Set([1, 5, 6]);

const xmlEsc = (s) => String(s ?? '')
  .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const colName = (i) => {
  let s = '', n = i + 1;
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
// 無圧縮(store)の簡易ZIP。xlsx（数万バイト）用途では十分
function buildZip(files) {
  const d = new Date();
  const dosDate = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const chunks = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/**
 * @param {{category: string, cells: (string|number)[]}[]} list 行データ（cellsは LEDGER_HEAD と同順）
 * @param {string} sheetName シート名（31文字以内・禁止文字なし）
 * @returns {Buffer} xlsx バイト列
 */
export function buildLedgerXlsx(list, sheetName) {
  const fills = [
    { t: 'none' }, { t: 'gray125' },
    { t: 'solid', rgb: 'FFD9D9D9' }, // 2 header
    { t: 'solid', rgb: 'FFD6EEF8' }, // 3 新規依頼
    { t: 'solid', rgb: 'FFFFFF00' }, // 4 修正依頼
    { t: 'solid', rgb: 'FFFFD6E0' }, // 5 入稿依頼
    { t: 'solid', rgb: 'FF595959' }  // 6 入稿送信済み
  ];
  const fillIdx = { '新規依頼': 3, '修正依頼': 4, '入稿依頼': 5, '入稿送信済み': 6 };
  const fonts = [
    { b: false, color: 'FF1F1F1F' },
    { b: true, color: 'FF1F1F1F' },
    { b: false, color: 'FFFFFFFF' }
  ];
  const xfs = [{ font: 0, fill: 0, border: 0, align: 'left', wrap: false }];
  const xfCache = new Map();
  const xf = (font, fill, border, align, wrap) => {
    const key = `${font}|${fill}|${border}|${align}|${wrap ? 1 : 0}`;
    if (xfCache.has(key)) return xfCache.get(key);
    xfs.push({ font, fill, border, align, wrap });
    const idx = xfs.length - 1;
    xfCache.set(key, idx);
    return idx;
  };
  const S_HEAD = xf(1, 2, 1, 'center', false);
  const rowStyle = (cat, isCenter) => {
    const fi = fillIdx[cat] || 0;
    const font = cat === '入稿送信済み' ? 2 : 0;
    return xf(font, fi, 1, isCenter ? 'center' : 'left', true);
  };

  const fontsXml = fonts.map((f) =>
    `<font>${f.b ? '<b/>' : ''}<sz val="10"/><color rgb="${f.color}"/><name val="Meiryo UI"/><family val="2"/></font>`).join('');
  const fillsXml = fills.map((f) => f.t === 'solid'
    ? `<fill><patternFill patternType="solid"><fgColor rgb="${f.rgb}"/><bgColor indexed="64"/></patternFill></fill>`
    : `<fill><patternFill patternType="${f.t}"/></fill>`).join('');
  const xfsXml = xfs.map((x) => {
    const attrs = `numFmtId="0" fontId="${x.font}" fillId="${x.fill}" borderId="${x.border}" xfId="0"` +
      (x.font !== 0 ? ' applyFont="1"' : '') + (x.fill !== 0 ? ' applyFill="1"' : '') +
      (x.border !== 0 ? ' applyBorder="1"' : '') + ' applyAlignment="1"';
    const al = `<alignment horizontal="${x.align}" vertical="center"${x.wrap ? ' wrapText="1"' : ''}/>`;
    return `<xf ${attrs}>${al}</xf>`;
  }).join('');
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="${fonts.length}">${fontsXml}</fonts>` +
    `<fills count="${fills.length}">${fillsXml}</fills>` +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border><left style="thin"><color rgb="FFC9C9C9"/></left><right style="thin"><color rgb="FFC9C9C9"/></right>` +
    `<top style="thin"><color rgb="FFC9C9C9"/></top><bottom style="thin"><color rgb="FFC9C9C9"/></bottom><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfsXml}</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  const colsXml = COL_W.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  let rowsXml = `<row r="1" ht="20" customHeight="1">${LEDGER_HEAD.map((h, i) =>
    `<c r="${colName(i)}1" s="${S_HEAD}" t="inlineStr"><is><t>${xmlEsc(h)}</t></is></c>`).join('')}</row>`;
  list.forEach((row, ri) => {
    const rn = ri + 2;
    rowsXml += `<row r="${rn}">${row.cells.map((v, i) => {
      const s = rowStyle(row.category, CENTER_COLS.has(i));
      return (v === '' || v == null)
        ? `<c r="${colName(i)}${rn}" s="${s}"/>`
        : `<c r="${colName(i)}${rn}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
    }).join('')}</row>`;
  });
  const last = colName(LEDGER_HEAD.length - 1) + (list.length + 1);
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<dimension ref="A1:${last}"/>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0">` +
    `<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="15"/>` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml}</sheetData>` +
    `<autoFilter ref="A1:${last}"/>` +
    `</worksheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="${xmlEsc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  return buildZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
  ]);
}

/**
 * 台帳スレッド配列 → Excel行データ（依頼日 firstInAt 降順）
 * @param {any[]} threads /api/overview の threads
 * @param {number} startMs 開始日 0:00（含む）
 * @param {number} endMs 終了日翌日 0:00（含まない）
 */
export function ledgerItemsForRange(threads, startMs, endMs) {
  const fmtDate = (ms) => {
    if (!ms) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };
  const mergedSubject = (t) => {
    const head = `${t.ledgerNo || ''}${t.storeName || ''}`;
    return [head, t.contentType || ''].filter(Boolean).join('／');
  };
  return threads.filter((t) => {
    // 台帳は Connect（AlineZ）の発注と手動追加行のみ（画面表示と同じ。2026-12-17 ユーザー指定）
    if (t.source !== 'manual' && t.source !== 'alinez') return false;
    const at = t.firstInAt || 0;
    return at >= startMs && at < endMs;
  }).sort((a, b) =>
    ((b.firstInAt || b.lastAt || 0) - (a.firstInAt || a.lastAt || 0)) || ((b.lastAt || 0) - (a.lastAt || 0))
  ).map((t) => ({
    category: t.category || '',
    cells: [
      t.ledgerNo || '', fmtDate(t.firstInAt), t.storeName || '', t.counterpart || '',
      t.contentType || '', t.category || '', t.creator || '', t.other || '', mergedSubject(t)
    ]
  }));
}
