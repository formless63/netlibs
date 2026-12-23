/**
 * This package's decimal rules on top of `@formless63/exact-decimal`, plus reading amounts and
 * currencies from display text. Internal: amounts leave this package as strings, and arithmetic on
 * them belongs to the caller.
 */
import {
  CURRENCY_CODE_PATTERN,
  compareDecimals as compareExact,
  decimalFromMinorUnits as fromMinorUnits,
  decimalFromNumberText as fromNumberText,
  decimalGrammar,
  type Decimal,
} from '@formless63/exact-decimal';

const PLAIN = /^\d+(?:\.\d+)?$/;
const MAX_DIGITS = 30;
/** An amount this package keeps: `MAX_DIGITS` digits and a point. */
const AMOUNT = decimalGrammar({ leadingZeros: true, maxIntegerDigits: MAX_DIGITS + 1, maxFractionDigits: MAX_DIGITS, maxLength: MAX_DIGITS + 1 });

/** "12.50", "12", "1.25e2" → exact non-negative decimal text, or null. */
export const decimalFromNumberText = (value: string): string | null => fromNumberText(value, { maxDigits: MAX_DIGITS });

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
  return decimalFromNumberText(fraction ? `${integer}.${fraction}` : integer);
}

/** "1250" with 2 digits → "12.50". Accepts only non-negative integers. */
export function decimalFromMinorUnits(value: string, digits: number): string | null {
  if (!Number.isInteger(digits) || digits < 0 || digits > 6) return null;
  return fromMinorUnits(value, digits, { maxDigits: MAX_DIGITS });
}

function parse(value: string): Decimal {
  const parsed = AMOUNT.parse(value);
  if (parsed === null) throw new RangeError('not an exact non-negative decimal');
  return parsed;
}

/** Compares two exact non-negative decimals that passed `isDecimal`: -1, 0 or 1. */
export const compareDecimals = (a: string, b: string): number => compareExact(parse(a), parse(b));

/** True when two decimals have the same value ("12.5" and "12.50"). */
export const sameDecimal = (a: string, b: string): boolean => compareDecimals(a, b) === 0;

export const isDecimal = (value: string): boolean => AMOUNT.parse(value) !== null;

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
  return CURRENCY_CODE_PATTERN.test(code) && knownCurrencies().has(code) ? code : null;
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
