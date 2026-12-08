/**
 * Internal exact-decimal helpers. Not exported from the package: amounts leave this package as
 * strings, and arithmetic on them belongs to the caller.
 */

const PLAIN = /^\d+(?:\.\d+)?$/;
const MAX_DIGITS = 30;

/** Removes leading zeros from the integer part; keeps the fraction exactly as written. */
function tidy(integer: string, fraction: string): string | null {
  const int = integer.replace(/^0+(?=\d)/, '');
  if (int.length + fraction.length > MAX_DIGITS) return null;
  return fraction ? `${int}.${fraction}` : int;
}

/** "12.50", "12", "1.25e2" → exact non-negative decimal text, or null. */
export function decimalFromNumberText(value: string): string | null {
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value.trim());
  if (!m) return null;
  let integer = m[1]!;
  let fraction = m[2] ?? '';
  const exponent = m[3] === undefined ? 0 : Number(m[3]);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_DIGITS) return null;
  if (exponent > 0) {
    const digits = integer + fraction.padEnd(exponent, '0');
    integer = digits.slice(0, integer.length + exponent);
    fraction = digits.slice(integer.length);
  } else if (exponent < 0) {
    const padded = integer.padStart(-exponent + 1, '0');
    fraction = padded.slice(padded.length + exponent) + fraction;
    integer = padded.slice(0, padded.length + exponent);
  }
  return tidy(integer, fraction);
}

export interface PriceTextOptions {
  /** How to read "1,234" or "1.234" when nothing else decides. Default '.'. */
  decimalSeparator?: '.' | ',' | undefined;
}

/**
 * Reads the first amount in display text: "$1,299.00", "1.299,00 €", "USD 19.99", "19,99".
 * Grouping is accepted only in groups of three. A lone separator followed by exactly three
 * digits is grouping unless `decimalSeparator` says otherwise. Negative amounts and text with
 * no digits ("Free", "Call for price") give null.
 */
export function decimalFromPriceText(input: string, options: PriceTextOptions = {}): string | null {
  const textValue = input.replace(/[   ']/g, ' ').trim();
  if (textValue.length === 0 || textValue.length > 200) return null;
  if (PLAIN.test(textValue)) return decimalFromNumberText(textValue);
  const m = /(-|−)?\s*\d[\d.,\s]*/.exec(textValue);
  if (!m) return null;
  if (m[1]) return null;
  const token = m[0].replace(/^[-−]\s*/, '').trim().replace(/[.,\s]+$/, '');
  const compact = token.replace(/\s(?=\d{3}(?:\D|$))/g, '');
  if (/\s/.test(compact)) {
    // Spaces that are not thousands groups: take the first number only.
    return decimalFromPriceText(compact.split(/\s/)[0]!, options);
  }
  const lastDot = compact.lastIndexOf('.');
  const lastComma = compact.lastIndexOf(',');
  let decimalSep: '.' | ',' | null;
  if (lastDot >= 0 && lastComma >= 0) decimalSep = lastDot > lastComma ? '.' : ',';
  else if (lastDot < 0 && lastComma < 0) decimalSep = null;
  else {
    const sep = lastDot >= 0 ? '.' : ',';
    const parts = compact.split(sep);
    const tail = parts[parts.length - 1]!;
    if (parts.length > 2) decimalSep = sep === '.' ? ',' : '.'; // "1.234.567" is grouping
    // "1,299" and "1.299" are grouping unless the caller says that separator is the decimal point.
    else if (tail.length === 3) decimalSep = options.decimalSeparator === sep ? sep : null;
    else decimalSep = sep;
  }
  const groupSep = decimalSep === '.' ? ',' : decimalSep === ',' ? '.' : null;
  let integer = compact;
  let fraction = '';
  if (decimalSep) {
    const at = compact.lastIndexOf(decimalSep);
    integer = compact.slice(0, at);
    fraction = compact.slice(at + 1);
    if (!/^\d+$/.test(fraction)) return null;
  }
  if (groupSep && integer.includes(groupSep)) {
    const groups = integer.split(groupSep);
    if (!/^\d{1,3}$/.test(groups[0]!) || groups.slice(1).some((g) => !/^\d{3}$/.test(g))) return null;
    integer = groups.join('');
  } else if (!decimalSep && /[.,]/.test(integer)) {
    const groups = integer.split(/[.,]/);
    if (!/^\d{1,3}$/.test(groups[0]!) || groups.slice(1).some((g) => !/^\d{3}$/.test(g))) return null;
    integer = groups.join('');
  }
  if (!/^\d+$/.test(integer)) return null;
  return tidy(integer, fraction);
}

/** "1250" with 2 digits → "12.50". Accepts only non-negative integers. */
export function decimalFromMinorUnits(value: string, digits: number): string | null {
  if (!/^\d+$/.test(value) || !Number.isInteger(digits) || digits < 0 || digits > 6) return null;
  if (digits === 0) return tidy(value, '');
  const padded = value.padStart(digits + 1, '0');
  return tidy(padded.slice(0, padded.length - digits), padded.slice(padded.length - digits));
}

/** Compares two exact non-negative decimals: -1, 0 or 1. */
export function compareDecimals(a: string, b: string): number {
  const [ai, af = ''] = a.split('.') as [string, string?];
  const [bi, bf = ''] = b.split('.') as [string, string?];
  const ain = ai.replace(/^0+(?=\d)/, '');
  const bin = bi.replace(/^0+(?=\d)/, '');
  if (ain.length !== bin.length) return ain.length < bin.length ? -1 : 1;
  if (ain !== bin) return ain < bin ? -1 : 1;
  const width = Math.max(af.length, bf.length);
  const x = af.padEnd(width, '0');
  const y = bf.padEnd(width, '0');
  return x === y ? 0 : x < y ? -1 : 1;
}

/** True when two decimals have the same value ("12.5" and "12.50"). */
export const sameDecimal = (a: string, b: string): boolean => compareDecimals(a, b) === 0;

export const isDecimal = (value: string): boolean => PLAIN.test(value) && value.length <= MAX_DIGITS + 1;

/** ISO 4217 shape check; does not consult a currency list. */
export function currencyCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/**
 * Currency named by text: an ISO code, or a symbol that names one currency in practice.
 * "$", "¥" and "kr" name several currencies and give null.
 */
export function currencyFromText(value: string): string | null {
  const code = /\b([A-Z]{3})\b/.exec(value)?.[1];
  if (code && code !== 'TAX' && code !== 'VAT') return code;
  if (value.includes('€')) return 'EUR';
  if (value.includes('£')) return 'GBP';
  if (value.includes('₹')) return 'INR';
  if (value.includes('₩')) return 'KRW';
  if (value.includes('₺')) return 'TRY';
  if (value.includes('₽')) return 'RUB';
  if (value.includes('₪')) return 'ILS';
  if (value.includes('₫')) return 'VND';
  return null;
}
