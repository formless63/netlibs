import { assertScale, formatUnits } from './arithmetic.ts';

export interface DecimalTextOptions {
  /** Most digits in the result, both sides of the point together. Default 30. */
  maxDigits?: number;
}

const DEFAULT_MAX_DIGITS = 30;
const NUMBER_TEXT = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const stripLeadingZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

/**
 * The text of a non-negative number, exponent allowed, as a plain decimal:
 * `12.50` → `12.50`, `1.25e2` → `125`, `5E-3` → `0.005`. Leading zeros are
 * removed, the places as written are kept, surrounding whitespace is ignored.
 * Null for a sign, any other text, or more than `maxDigits` digits (or an
 * exponent beyond it).
 */
export function decimalFromNumberText(value: string, options: DecimalTextOptions = {}): string | null {
  const maxDigits = options.maxDigits ?? DEFAULT_MAX_DIGITS;
  const match = NUMBER_TEXT.exec(value.trim());
  if (!match) return null;
  let integer = match[1]!;
  let fraction = match[2] ?? '';
  const exponent = match[3] === undefined ? 0 : Number(match[3]);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > maxDigits) return null;
  if (exponent > 0) {
    const digits = integer + fraction.padEnd(exponent, '0');
    integer = digits.slice(0, integer.length + exponent);
    fraction = digits.slice(integer.length);
  } else if (exponent < 0) {
    const padded = integer.padStart(-exponent + 1, '0');
    fraction = padded.slice(padded.length + exponent) + fraction;
    integer = padded.slice(0, padded.length + exponent);
  }
  integer = stripLeadingZeros(integer);
  if (integer.length + fraction.length > maxDigits) return null;
  return fraction ? `${integer}.${fraction}` : integer;
}

/**
 * A string of minor units as a decimal with `scale` places: `1250` at 2 →
 * `12.50`. Null for anything but digits, or more than `maxDigits` digits in
 * the result. Throws `RangeError` for a scale that is not a whole number from
 * 0 to `MAX_SCALE`.
 */
export function decimalFromMinorUnits(value: string, scale: number, options: DecimalTextOptions = {}): string | null {
  assertScale(scale);
  if (!/^\d+$/.test(value)) return null;
  const digits = stripLeadingZeros(value);
  // Checked before BigInt, so the work is bounded however long the input is.
  if (Math.max(digits.length, scale + 1) > (options.maxDigits ?? DEFAULT_MAX_DIGITS)) return null;
  return formatUnits(BigInt(digits), scale);
}
