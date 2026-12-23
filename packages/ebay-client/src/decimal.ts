/**
 * Decimal-string arithmetic for the few amounts eBay does not report itself (a unit price, a refund
 * total), on top of `@formless63/exact-decimal`. Internal: not exported from the package. Callers pass
 * strings that match `DECIMAL`.
 */
import * as exact from '@formless63/exact-decimal';

const LIMITS = { signed: true, leadingZeros: true, maxFractionDigits: 12 };

/** An amount as eBay may report it. */
export const DECIMAL = exact.decimalGrammar({ ...LIMITS, maxIntegerDigits: 30 }).pattern;

/** Wider than `DECIMAL`: a sum of reported amounts can have more digits and is an operand again. */
const operand = exact.decimalGrammar({ ...LIMITS, maxIntegerDigits: 60 });

function parse(value: string): exact.Decimal {
  const parsed = operand.parse(value);
  if (parsed === null) throw new SyntaxError('not a decimal string');
  return parsed;
}

/** Exact sum. The result's scale is the largest input scale (at least `minScale`). */
export function sumDecimals(values: readonly string[], minScale = 0): string {
  return exact.formatDecimal(exact.sumDecimals(values.map(parse), minScale));
}

/** The number of digits after the point. */
export function scaleOf(value: string): number {
  return parse(value).scale;
}

/** Magnitude: `-12.50` becomes `12.50`. */
export function absDecimal(value: string): string {
  return value.startsWith('-') ? value.slice(1) : value;
}

/** -1, 0 or 1. */
export function compareDecimals(a: string, b: string): number {
  return exact.compareDecimals(parse(a), parse(b));
}

/** Longest quotient `divideExact` will produce before giving up. */
const MAX_QUOTIENT_SCALE = 6;

/**
 * Exact `value / divisor`, or null when the quotient does not terminate within six decimal places. Never
 * rounds: a rounded unit price that no longer multiplies back to the reported line cost is worse than none.
 * The result keeps at least the dividend's scale (`45.00 / 2` is `22.50`).
 */
export function divideExact(value: string, divisor: bigint): string | null {
  const dividend = parse(value);
  const quotient = exact.divideExact(dividend, { units: divisor, scale: 0 }, { minScale: dividend.scale, maxScale: MAX_QUOTIENT_SCALE });
  return quotient === null ? null : exact.formatDecimal(quotient);
}
