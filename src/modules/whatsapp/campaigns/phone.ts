import {
  isSupportedCountry,
  parsePhoneNumberFromString,
  type CountryCode,
  type PhoneNumber,
} from '../../../../vendor/libphonenumber-js/libphonenumber';
import { normalizePhone } from '../gateway/whatsappContact';

export type { CountryCode };

export type PhoneCheck =
  | { ok: true; phone: string; country: string | null }
  | { ok: false; reason: string };

const EGYPT_MOBILE = /^201[0125]\d{8}$/;

export function resolveDefaultCountry(raw: unknown): CountryCode {
  const code = String(raw || 'EG')
    .trim()
    .toUpperCase();
  return isSupportedCountry(code) ? (code as CountryCode) : 'EG';
}

function toAsciiDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

function clean(raw: unknown): string {
  let text = toAsciiDigits(String(raw ?? ''))
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .trim();
  text = text.replace(/^'+/, '').replace(/^tel:/i, '').trim();
  // Numbers exported as floats, e.g. "1012345678.0"
  if (/^\+?\d+\.0+$/.test(text)) text = text.replace(/\.0+$/, '');
  return text;
}

function parse(input: string, country?: CountryCode): PhoneNumber | null {
  const parsed = parsePhoneNumberFromString(input, { defaultCountry: country, extract: false });
  return parsed && parsed.isValid() ? parsed : null;
}

/** Validate one phone and return E.164 digits without "+" (the gateway format). */
export function checkCampaignPhone(raw: unknown, defaultCountry: CountryCode = 'EG'): PhoneCheck {
  const text = clean(raw);
  if (!text) return { ok: false, reason: 'قيمة فارغة' };
  if (/^\d+(\.\d+)?e\+?\d+$/i.test(text)) {
    return { ok: false, reason: 'الرقم محفوظ بصيغة علمية وفقد بعض أرقامه' };
  }
  if (!/^\+?[\d\s\-()./]+$/.test(text)) {
    return { ok: false, reason: 'يحتوي على رموز غير صالحة' };
  }

  const digits = text.replace(/\D/g, '');
  if (digits.length < 7) return { ok: false, reason: 'الرقم قصير جداً' };
  if (digits.length > 17) return { ok: false, reason: 'الرقم طويل جداً' };

  let parsed: PhoneNumber | null;
  if (text.startsWith('+')) {
    parsed = parse(`+${digits}`);
  } else if (digits.startsWith('00')) {
    parsed = parse(`+${digits.slice(2)}`);
  } else if (defaultCountry === 'EG' && /^(0?1[0125]\d{8})$/.test(digits)) {
    parsed = parse(`+20${digits.replace(/^0/, '')}`);
  } else if (defaultCountry === 'EG' && /^200?1[0125]\d{8}$/.test(digits)) {
    parsed = parse(`+20${digits.replace(/^200?/, '')}`);
  } else {
    parsed = parse(digits, defaultCountry);
    // Excel drops the "+", so fall back to reading the digits as international.
    if (!parsed && !digits.startsWith('0') && digits.length >= 10) parsed = parse(`+${digits}`);
  }

  if (!parsed) return { ok: false, reason: 'رقم هاتف غير صالح' };

  const phone = parsed.number.slice(1);
  if (phone.startsWith('20') && !EGYPT_MOBILE.test(phone)) {
    return { ok: false, reason: 'ليس رقم موبايل مصري' };
  }
  const type = parsed.getType();
  if (type && type !== 'MOBILE' && type !== 'FIXED_LINE_OR_MOBILE' && type !== 'VOIP') {
    return { ok: false, reason: 'ليس رقم موبايل' };
  }
  // The shared gateway client re-normalizes its input; never let it alter the target.
  if (normalizePhone(phone) !== phone) {
    return { ok: false, reason: 'صيغة الرقم غير مدعومة' };
  }
  return { ok: true, phone, country: parsed.country ?? null };
}

export type AnalyzedRow = {
  row: number;
  raw: string;
  phone: string | null;
  status: 'valid' | 'duplicate' | 'invalid' | 'opted_out';
  reason: string | null;
};

export type ImportSummary = {
  total: number;
  valid: number;
  duplicate: number;
  invalid: number;
  opted_out: number;
  empty: number;
};

export function analyzePhones(
  cells: Array<{ row: number; value: string }>,
  defaultCountry: CountryCode,
  optedOut: Set<string> = new Set(),
): { rows: AnalyzedRow[]; summary: ImportSummary } {
  const seen = new Map<string, number>();
  const rows: AnalyzedRow[] = [];
  const summary: ImportSummary = {
    total: 0,
    valid: 0,
    duplicate: 0,
    invalid: 0,
    opted_out: 0,
    empty: 0,
  };

  for (const cell of cells) {
    const raw = String(cell.value ?? '').trim();
    if (!raw) {
      summary.empty += 1;
      continue;
    }
    summary.total += 1;
    const shown = raw.slice(0, 64);
    const check = checkCampaignPhone(raw, defaultCountry);
    if (!check.ok) {
      summary.invalid += 1;
      rows.push({
        row: cell.row,
        raw: shown,
        phone: null,
        status: 'invalid',
        reason: check.reason,
      });
      continue;
    }
    const first = seen.get(check.phone);
    if (first !== undefined) {
      summary.duplicate += 1;
      rows.push({
        row: cell.row,
        raw: shown,
        phone: check.phone,
        status: 'duplicate',
        reason: `مكرر مع الصف ${first}`,
      });
      continue;
    }
    seen.set(check.phone, cell.row);
    if (optedOut.has(check.phone)) {
      summary.opted_out += 1;
      rows.push({
        row: cell.row,
        raw: shown,
        phone: check.phone,
        status: 'opted_out',
        reason: 'طلب إيقاف الرسائل',
      });
      continue;
    }
    summary.valid += 1;
    rows.push({ row: cell.row, raw: shown, phone: check.phone, status: 'valid', reason: null });
  }
  return { rows, summary };
}
