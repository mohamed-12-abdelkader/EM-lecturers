import * as XLSX from 'xlsx';
import type { CountryCode } from 'libphonenumber-js/max';
import { CAMPAIGN_LIMITS } from './constants';
import { analyzePhones, checkCampaignPhone, type AnalyzedRow, type ImportSummary } from './phone';

export class ImportError extends Error {}

type SheetGrid = { name: string; rows: Array<{ row: number; cells: string[] }>; width: number };

const MAX_COLUMNS = 100;
const PHONE_HEADER =
  /phone|mobile|mob|tel|whats|cell|contact|number|msisdn|رقم|هاتف|تليفون|تلفون|موبايل|محمول|جوال|واتس|تواصل/i;

function hasExcelSignature(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  const zip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const ole = buf
    .subarray(0, 8)
    .equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  return zip || ole;
}

function cellText(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v == null) return '';
  if (cell.t === 'n' && typeof cell.v === 'number') {
    // Keep formatted text only when it preserves leading zeros.
    if (typeof cell.w === 'string' && /^0\d+$/.test(cell.w)) return cell.w;
    if (Number.isInteger(cell.v)) return cell.v.toFixed(0);
    return String(cell.v);
  }
  if (cell.t === 'e') return '';
  return String(cell.v).trim();
}

function readGrid(name: string, sheet: XLSX.WorkSheet): SheetGrid {
  const rows: SheetGrid['rows'] = [];
  if (!sheet?.['!ref']) return { name, rows, width: 0 };
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const lastCol = Math.min(range.e.c, range.s.c + MAX_COLUMNS - 1);
  const width = lastCol + 1;
  const data = (sheet['!data'] as XLSX.CellObject[][] | undefined) ?? [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const line = data[r];
    if (!line) continue;
    const cells: string[] = [];
    let filled = false;
    for (let c = 0; c < width; c++) {
      const text = cellText(line[c]);
      if (text) filled = true;
      cells.push(text);
    }
    if (!filled) continue;
    if (rows.length > CAMPAIGN_LIMITS.maxSheetRows) {
      throw new ImportError(`الحد الأقصى ${CAMPAIGN_LIMITS.maxSheetRows} صف في الورقة الواحدة`);
    }
    rows.push({ row: r + 1, cells });
  }
  return { name, rows, width };
}

export function readWorkbook(buffer: Buffer, fileName: string): SheetGrid[] {
  if (!/\.(xlsx|xls)$/i.test(fileName || '')) {
    throw new ImportError('الصيغ المدعومة هي .xlsx و .xls فقط');
  }
  if (!hasExcelSignature(buffer)) {
    throw new ImportError('الملف ليس ملف Excel صالحاً');
  }
  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buffer, {
      type: 'buffer',
      dense: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      sheetRows: CAMPAIGN_LIMITS.maxSheetRows + 100,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    throw new ImportError(
      /password|encrypt/i.test(msg) ? 'الملف محمي بكلمة مرور' : 'تعذّرت قراءة ملف Excel',
    );
  }
  const grids = wb.SheetNames.map((n) => {
    const sheet = wb.Sheets[n];
    if (sheet?.['!fullref']) {
      throw new ImportError(`الحد الأقصى ${CAMPAIGN_LIMITS.maxSheetRows} صف في الورقة الواحدة`);
    }
    return readGrid(n, sheet);
  }).filter((g) => g.rows.length > 0);
  if (!grids.length) throw new ImportError('ملف Excel فارغ');
  return grids;
}

function looksLikePhone(value: string): boolean {
  return value.replace(/[^0-9٠-٩]/g, '').length >= 7;
}

function detectHeader(grid: SheetGrid): boolean {
  const first = grid.rows[0].cells.filter(Boolean);
  return !first.some(looksLikePhone);
}

function detectColumn(grid: SheetGrid, hasHeader: boolean, country: CountryCode): number {
  const header = hasHeader ? grid.rows[0].cells : [];
  const sample = grid.rows.slice(hasHeader ? 1 : 0, (hasHeader ? 1 : 0) + 200);
  let best = 0;
  let bestScore = -1;
  for (let c = 0; c < grid.width; c++) {
    let hits = 0;
    let digits = 0;
    for (const r of sample) {
      const v = r.cells[c];
      if (!v) continue;
      if (checkCampaignPhone(v, country).ok) hits += 1;
      else if (looksLikePhone(v)) digits += 1;
    }
    const named = PHONE_HEADER.test(header[c] || '') ? 0.5 : 0;
    const score = hits + digits * 0.1 + (hits || digits ? named * sample.length : named * 0.1);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

export type ImportOptions = {
  sheet?: string;
  column?: number;
  hasHeader?: boolean;
  country: CountryCode;
};

export type ImportAnalysis = {
  file_name: string;
  sheets: Array<{ name: string; rows: number }>;
  sheet: string;
  has_header: boolean;
  column: number;
  country: string;
  columns: Array<{ index: number; letter: string; label: string; sample: string[] }>;
  summary: ImportSummary;
  rows: AnalyzedRow[];
};

export function analyzeWorkbook(
  buffer: Buffer,
  fileName: string,
  opts: ImportOptions,
  optedOut: Set<string> = new Set(),
): ImportAnalysis {
  const grids = readWorkbook(buffer, fileName);
  const grid = opts.sheet ? grids.find((g) => g.name === opts.sheet) : grids[0];
  if (!grid) throw new ImportError('ورقة العمل المحددة غير موجودة');

  const hasHeader = opts.hasHeader ?? detectHeader(grid);
  const column = opts.column ?? detectColumn(grid, hasHeader, opts.country);
  if (!Number.isInteger(column) || column < 0 || column >= grid.width) {
    throw new ImportError('العمود المحدد غير موجود');
  }

  const body = hasHeader ? grid.rows.slice(1) : grid.rows;
  const columns: ImportAnalysis['columns'] = [];
  for (let c = 0; c < grid.width; c++) {
    const sample: string[] = [];
    for (const r of body) {
      if (r.cells[c]) sample.push(r.cells[c].slice(0, 40));
      if (sample.length === 3) break;
    }
    const title = hasHeader ? grid.rows[0].cells[c] : '';
    if (!title && !sample.length && c !== column) continue;
    const letter = XLSX.utils.encode_col(c);
    columns.push({ index: c, letter, label: (title || `العمود ${letter}`).slice(0, 80), sample });
  }

  const { rows, summary } = analyzePhones(
    body.map((r) => ({ row: r.row, value: r.cells[column] || '' })),
    opts.country,
    optedOut,
  );

  return {
    file_name: fileName,
    sheets: grids.map((g) => ({ name: g.name, rows: g.rows.length })),
    sheet: grid.name,
    has_header: hasHeader,
    column,
    country: opts.country,
    columns,
    summary,
    rows,
  };
}

/** Build an .xlsx file. Strings are stored as text cells, so they never run as formulas. */
export function buildWorkbook(
  sheets: Array<{ name: string; rows: Array<Array<string | number | null>>; widths?: number[] }>,
): Buffer {
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  for (const s of sheets) {
    const ws = XLSX.utils.aoa_to_sheet(s.rows.map((r) => r.map((v) => (v == null ? '' : v))));
    if (s.widths) ws['!cols'] = s.widths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
}
