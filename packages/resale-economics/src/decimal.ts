/**
 * Internal exact decimal arithmetic. Not exported from the package.
 *
 * A value is a `bigint` count of units at a stated scale: `12.34` at scale 2
 * is `1234n`. Nothing here ever passes through a JavaScript `number`.
 */

export const ROUNDING_MODES = ['half-up', 'half-even', 'half-down', 'up', 'down', 'ceiling', 'floor'] as const;
/**
 * How a value between two representable amounts is rounded.
 *
 * - `half-up`: nearest, a tie away from zero (`2.5` → `3`, `-2.5` → `-3`).
 * - `half-even`: nearest, a tie to the even neighbour (`2.5` → `2`, `3.5` → `4`).
 * - `half-down`: nearest, a tie toward zero (`2.5` → `2`).
 * - `up`: away from zero. `down`: toward zero (truncate).
 * - `ceiling`: toward positive infinity. `floor`: toward negative infinity.
 */
export type RoundingMode = (typeof ROUNDING_MODES)[number];

/** Longest decimal string accepted, so a hostile input cannot cost unbounded work. */
export const MAX_DECIMAL_LENGTH = 64;
const DECIMAL = /^-?(\d+)(?:\.(\d+))?$/;

export interface Decimal {
  units: bigint;
  scale: number;
}

/** A plain decimal string (`-12.5`, `0`, `003.10`) or null: no `+`, exponent, spaces or separators. */
export function parseDecimal(value: unknown): Decimal | null {
  if (typeof value !== 'string' || value.length > MAX_DECIMAL_LENGTH) return null;
  const match = DECIMAL.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? '';
  const magnitude = BigInt(match[1]! + fraction);
  return { units: value.startsWith('-') ? -magnitude : magnitude, scale: fraction.length };
}

export const pow10 = (exponent: number): bigint => 10n ** BigInt(exponent);

/** `value` at `scale` without rounding, or null when that would drop a non-zero digit. */
export function rescaleExact(value: Decimal, scale: number): bigint | null {
  if (scale >= value.scale) return value.units * pow10(scale - value.scale);
  const factor = pow10(value.scale - scale);
  return value.units % factor === 0n ? value.units / factor : null;
}

/** `numerator / denominator` rounded to an integer by `mode`. The denominator must not be zero. */
export function divide(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new RangeError('division by zero');
  let n = numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const quotient = n / d;
  const remainder = n % d;
  if (remainder === 0n) return quotient;
  const negative = n < 0n;
  const twice = (negative ? -remainder : remainder) * 2n;
  let away: boolean;
  switch (mode) {
    case 'down':
      away = false;
      break;
    case 'up':
      away = true;
      break;
    case 'ceiling':
      away = !negative;
      break;
    case 'floor':
      away = negative;
      break;
    case 'half-up':
      away = twice >= d;
      break;
    case 'half-down':
      away = twice > d;
      break;
    case 'half-even':
      away = twice > d || (twice === d && quotient % 2n !== 0n);
      break;
  }
  return away ? (negative ? quotient - 1n : quotient + 1n) : quotient;
}

/** `value` (at `from`) at the smaller or equal scale `to`, rounded by `mode`. */
export function roundTo(value: bigint, from: number, to: number, mode: RoundingMode): bigint {
  return to >= from ? value * pow10(to - from) : divide(value, pow10(from - to), mode);
}

/** `amount × percent / 100`, at the amount's scale, rounded by `mode`. */
export function percentOf(amount: bigint, percent: Decimal, mode: RoundingMode): bigint {
  return divide(amount * percent.units, 100n * pow10(percent.scale), mode);
}

/** `part / whole × 100` as a percentage with `scale` decimals, or null when `whole` is zero. */
export function ratioPercent(part: bigint, whole: bigint, scale: number, mode: RoundingMode): string | null {
  if (whole === 0n) return null;
  return format(divide(part * 100n * pow10(scale), whole, mode), scale);
}

/** Units at `scale` as a plain decimal string with exactly `scale` decimals. */
export function format(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale === 0 ? '' : `.${digits.slice(digits.length - scale)}`;
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

/** Null-propagating helpers: an unknown operand makes the result unknown. */
export type Maybe = bigint | null;

export function sum(...values: Maybe[]): Maybe {
  let total = 0n;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return total;
}

export function sub(a: Maybe, b: Maybe): Maybe {
  return a === null || b === null ? null : a - b;
}

export function mul(a: Maybe, b: Maybe): Maybe {
  return a === null || b === null ? null : a * b;
}

export function fmt(value: Maybe, scale: number): string | null {
  return value === null ? null : format(value, scale);
}
