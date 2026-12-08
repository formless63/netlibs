/**
 * Exact non-negative decimal arithmetic for money on the wire. Internal: not
 * exported from the package.
 *
 * A value is `units / 10^scale` with `units` a `bigint`, so nothing passes
 * through a float and values beyond 2^53 stay exact.
 */

/** A non-negative decimal string: `0`, `12`, `12.5`, `1234.50`. No sign, exponent, grouping or leading zeros. */
export const DECIMAL_PATTERN = /^(?:0|[1-9]\d{0,29})(?:\.\d{1,12})?$/;

export interface Decimal {
  readonly units: bigint;
  readonly scale: number;
}

export function parseDecimal(value: string): Decimal | null {
  if (!DECIMAL_PATTERN.test(value)) return null;
  const [whole, fraction = ''] = value.split('.') as [string, string?];
  return { units: BigInt(whole + fraction), scale: fraction.length };
}

/** Formats with exactly `value.scale` places. */
export function formatDecimal(value: Decimal): string {
  const negative = value.units < 0n;
  const digits = (negative ? -value.units : value.units).toString().padStart(value.scale + 1, '0');
  const sign = negative ? '-' : '';
  if (value.scale === 0) return sign + digits;
  return `${sign}${digits.slice(0, -value.scale)}.${digits.slice(-value.scale)}`;
}

function rescale(value: Decimal, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

export function compare(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale);
  const left = rescale(a, scale);
  const right = rescale(b, scale);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: rescale(a, scale) + rescale(b, scale), scale };
}

/** Drops trailing zero places, but never below `minScale`. */
export function trim(value: Decimal, minScale: number): Decimal {
  let { units, scale } = value;
  while (scale > minScale && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  return { units, scale };
}

/**
 * The midpoint of two values, exactly. `(a + b) / 2` always terminates one
 * place after the wider input, so no rounding is ever needed; the result keeps
 * the inputs' scale when the extra place is zero (`10.00`/`30.00` → `20.00`,
 * `10.01`/`10.02` → `10.015`).
 */
export function midpoint(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  const sum = rescale(a, scale) + rescale(b, scale);
  return trim({ units: sum * 5n, scale: scale + 1 }, scale);
}

/** Places beyond `max(scale, 2)` that `divide` keeps. Lot sizes are at most 1,000,000, so a positive quotient never rounds to zero. */
export const DIVISION_EXTRA_PLACES = 6;

/**
 * Divides by a positive whole number. The quotient is exact when it terminates
 * within `max(value.scale, 2) + DIVISION_EXTRA_PLACES` places, using the fewest
 * places at or above `value.scale`. Otherwise it is rounded half up (values are
 * non-negative) at that many places and `exact` is false. A positive value
 * never becomes zero: if it would, more places are kept.
 */
export function divide(value: Decimal, divisor: bigint): { value: Decimal; exact: boolean } {
  if (divisor <= 0n) throw new RangeError('divisor must be positive');
  let limit = Math.max(value.scale, 2) + DIVISION_EXTRA_PLACES;
  for (let scale = value.scale; scale <= limit; scale += 1) {
    const scaled = value.units * 10n ** BigInt(scale - value.scale);
    if (scaled % divisor === 0n) return { value: { units: scaled / divisor, scale }, exact: true };
  }
  for (;;) {
    const scaled = value.units * 10n ** BigInt(limit - value.scale);
    const quotient = scaled / divisor;
    const remainder = scaled % divisor;
    const rounded = remainder * 2n >= divisor ? quotient + 1n : quotient;
    if (rounded > 0n || value.units === 0n) return { value: { units: rounded, scale: limit }, exact: false };
    limit += 1;
  }
}
