/**
 * Exact decimal-string arithmetic for the few amounts eBay does not report itself (a unit price, a
 * refund total). Scaled `bigint`, never floats. Internal: not exported from the package.
 */

export const DECIMAL = /^-?\d{1,30}(\.\d{1,12})?$/;

interface Scaled {
  units: bigint;
  scale: number;
}

function parse(value: string): Scaled {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const units = BigInt(whole + fraction);
  return { units: negative ? -units : units, scale: fraction.length };
}

function rescale(value: Scaled, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

function format(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale === 0 ? '' : `.${digits.slice(digits.length - scale)}`;
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

/** Exact sum. The result's scale is the largest input scale (at least `minScale`). */
export function sumDecimals(values: readonly string[], minScale = 0): string {
  const parsed = values.map(parse);
  const scale = parsed.reduce((max, item) => Math.max(max, item.scale), minScale);
  return format(
    parsed.reduce((total, item) => total + rescale(item, scale), 0n),
    scale
  );
}

/** The number of digits after the point. */
export function scaleOf(value: string): number {
  return parse(value).scale;
}

/** Magnitude: `-12.50` becomes `12.50`. */
export function absDecimal(value: string): string {
  return value.startsWith('-') ? value.slice(1) : value;
}

export function isZeroDecimal(value: string): boolean {
  return parse(value).units === 0n;
}

/** -1, 0 or 1. */
export function compareDecimals(a: string, b: string): number {
  const left = parse(a);
  const right = parse(b);
  const scale = Math.max(left.scale, right.scale);
  const difference = rescale(left, scale) - rescale(right, scale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/** Longest quotient `divideExact` will produce before giving up. */
const MAX_QUOTIENT_SCALE = 6;

/**
 * Exact `a / b`, or null when the quotient does not terminate within six decimal places. Never rounds:
 * a rounded unit price that no longer multiplies back to the reported line cost is worse than none.
 * The result keeps at least the dividend's scale (`45.00 / 2` is `22.50`).
 */
export function divideExact(a: string, b: string): string | null {
  const left = parse(a);
  const right = parse(b);
  if (right.units === 0n) return null;
  const scale = Math.max(left.scale, right.scale);
  let numerator = rescale(left, scale);
  let denominator = rescale(right, scale);
  const negative = numerator < 0n !== denominator < 0n;
  if (numerator < 0n) numerator = -numerator;
  if (denominator < 0n) denominator = -denominator;
  for (let quotientScale = 0; quotientScale <= MAX_QUOTIENT_SCALE; quotientScale += 1) {
    const scaled = numerator * 10n ** BigInt(quotientScale);
    if (scaled % denominator === 0n) {
      const resultScale = Math.max(quotientScale, left.scale);
      const units = (scaled / denominator) * 10n ** BigInt(resultScale - quotientScale);
      return format(negative ? -units : units, resultScale);
    }
  }
  return null;
}
