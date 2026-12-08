import type { Availability } from './types.ts';

/** Collapses whitespace and trims; null when blank. Cuts at `max` characters. */
export function cleanText(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const t = value.replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  return t.length > max ? t.slice(0, max) : t;
}

/** Text of an HTML fragment (e.g. a description field holding markup), without evaluating it. */
export function stripTags(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}

const SCHEMA_AVAILABILITY: Record<string, Availability> = {
  instock: 'in_stock',
  limitedavailability: 'limited',
  outofstock: 'out_of_stock',
  soldout: 'sold_out',
  preorder: 'preorder',
  presale: 'presale',
  backorder: 'backorder',
  madetoorder: 'made_to_order',
  discontinued: 'discontinued',
  reserved: 'reserved',
  onlineonly: 'online_only',
  instoreonly: 'in_store_only',
};

/**
 * Maps schema.org availability (URL or bare name, any case) and common storefront wording to
 * an `Availability`. Unrecognized text gives `unknown`; nothing is guessed from prices.
 */
export function availabilityFrom(value: string | null | undefined): Availability {
  if (!value) return 'unknown';
  const raw = value.trim();
  const tail = raw.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '').replace(/[\s_-]/g, '').toLowerCase();
  const direct = SCHEMA_AVAILABILITY[tail];
  if (direct) return direct;
  const t = raw.toLowerCase();
  if (/\bsold[\s-]?out\b/.test(t)) return 'sold_out';
  if (/\bout[\s-]of[\s-]stock\b|\bunavailable\b|\bnot available\b|\bno stock\b/.test(t)) return 'out_of_stock';
  if (/\bpre[\s-]?order\b/.test(t)) return 'preorder';
  if (/\bback[\s-]?order/.test(t)) return 'backorder';
  if (/\bdiscontinued\b/.test(t)) return 'discontinued';
  if (/\blow stock\b|\bonly \d+ left\b|\blimited\b/.test(t)) return 'limited';
  if (/\bin[\s-]stock\b|^available\b|\bavailable now\b|^instock$/.test(t)) return 'in_stock';
  return 'unknown';
}

/** "12 in stock", "Only 3 left" or a bare "7": a count the page states. Null otherwise. */
export function statedQuantity(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = value.replace(/\s+/g, ' ').trim();
  const m = /^(?:only )?(\d{1,3}(?:,\d{3})*|\d+)(?: (?:in stock|left|available|left in stock))?$/i.exec(t);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ''));
  return Number.isSafeInteger(n) ? n : null;
}

/** Non-negative safe integer from a JSON number or digit string; null otherwise. */
export function integerFrom(value: string | null): number | null {
  if (value === null || !/^\d{1,15}$/.test(value)) return null;
  return Number(value);
}

function gtinCheckDigitValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length - 1; i++) {
    const d = digits.charCodeAt(digits.length - 2 - i) - 48;
    sum += i % 2 === 0 ? d * 3 : d;
  }
  return (10 - (sum % 10)) % 10 === digits.charCodeAt(digits.length - 1) - 48;
}

export interface GtinReading {
  gtin: string;
  valid: boolean;
  upc: string | null;
  ean: string | null;
  isbn: string | null;
}

/**
 * Reads a GTIN-8/12/13/14 (spaces and dashes removed). With a valid check digit a 12-digit code
 * is also a UPC-A, a 13-digit one an EAN-13, and 978/979 EAN-13s are ISBN-13s. Null when the
 * value is not 8, 12, 13 or 14 digits.
 */
export function readGtin(value: string): GtinReading | null {
  const digits = value.replace(/[\s-]/g, '');
  if (!/^(?:\d{8}|\d{12,14})$/.test(digits)) return null;
  const valid = gtinCheckDigitValid(digits);
  return {
    gtin: digits,
    valid,
    upc: valid && digits.length === 12 ? digits : null,
    ean: valid && digits.length === 13 ? digits : null,
    isbn: valid && digits.length === 13 && /^97[89]/.test(digits) ? digits : null,
  };
}

/** ISBN-10 or ISBN-13 digits (dashes removed) with a valid check digit; null otherwise. */
export function readIsbn(value: string): string | null {
  const v = value.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(v)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (v[i] === 'X' ? 10 : Number(v[i])) * (10 - i);
    return sum % 11 === 0 ? v : null;
  }
  if (/^97[89]\d{10}$/.test(v)) return gtinCheckDigitValid(v) ? v : null;
  return null;
}
