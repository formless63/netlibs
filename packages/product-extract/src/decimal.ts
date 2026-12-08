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
  /** The decimal separator, when the caller knows it. */
  decimalSeparator?: '.' | ',' | undefined;
  /** The amount's currency, when known: its minor digits decide "1.234" (KWD) vs "1,234" (USD). */
  currency?: string | null | undefined;
}

/**
 * Reads the first amount in display text: "$1,299.00", "1.299,00 €", "USD 19.99", "19,99".
 * Grouping is accepted only in groups of three. A lone separator followed by exactly three
 * digits ("1,299", "12.345") is a decimal point only for a three-digit currency (KWD, BHD …) or
 * when `decimalSeparator` names it; it is grouping when the currency or a currency symbol shows
 * at most two minor digits; with no currency at all it is ambiguous and gives null. Negative
 * amounts and text with no digits ("Free", "Call for price") give null.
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
    else if (tail.length === 3) {
      const digits = currencyDigits(options.currency ?? currencyFromText(textValue)) ?? (TWO_DIGIT_SYMBOLS.test(textValue) ? 2 : null);
      if (options.decimalSeparator !== undefined) decimalSep = options.decimalSeparator === sep ? sep : null;
      else if (digits === 3) decimalSep = sep;
      else if (digits !== null) decimalSep = null;
      else return null; // "1,299" with no currency: 1299 or 1.299
    }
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

let known: Set<string> | null = null;
const digitsCache = new Map<string, number | null>();

/** ISO 4217 codes this runtime knows (`Intl.supportedValuesOf`, Node 22+ and Bun). */
function knownCurrencies(): Set<string> {
  known ??= new Set(Intl.supportedValuesOf('currency'));
  return known;
}

/** An ISO 4217 code the runtime recognizes, upper-cased; null otherwise. */
export function currencyCode(value: string | null | undefined): string | null {
  if (!value) return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) && knownCurrencies().has(code) ? code : null;
}

/** Minor-unit digits of a currency (USD 2, JPY 0, KWD 3), or null when unknown. */
export function currencyDigits(code: string | null | undefined): number | null {
  const c = currencyCode(code);
  if (c === null) return null;
  if (!digitsCache.has(c)) {
    let digits: number | null = null;
    try {
      digits = new Intl.NumberFormat('en', { style: 'currency', currency: c }).resolvedOptions().maximumFractionDigits ?? null;
    } catch {
      digits = null;
    }
    digitsCache.set(c, digits);
  }
  return digitsCache.get(c) ?? null;
}

const SYMBOLS: [string, string][] = [
  ['€', 'EUR'],
  ['£', 'GBP'],
  ['₹', 'INR'],
  ['₩', 'KRW'],
  ['₺', 'TRY'],
  ['₽', 'RUB'],
  ['₪', 'ILS'],
  ['₫', 'VND'],
];
/** Symbols of currencies with at most two minor digits, whichever currency they stand for. */
const TWO_DIGIT_SYMBOLS = /[$€£¥₹₩₺₽₪₫¢]/;

/**
 * Currency named by display text: an ISO code written next to the amount ("USD 19.99",
 * "19,99 EUR"), or a symbol that names one currency in practice. "$", "¥" and "kr" name several
 * currencies and give null; so do three capital letters that are not next to a number or not a
 * known code.
 */
export function currencyFromText(value: string): string | null {
  const before = /(?:^|[^A-Za-z])([A-Z]{3})\s?(?=[\d.,])/.exec(value)?.[1];
  const after = /[\d.,]\s?([A-Z]{3})(?![A-Za-z])/.exec(value)?.[1];
  for (const code of [before, after]) {
    const c = currencyCode(code);
    if (c) return c;
  }
  for (const [symbol, code] of SYMBOLS) if (value.includes(symbol)) return code;
  return null;
}
