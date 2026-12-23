/** `units / 10^scale`: `12.34` is `{ units: 1234n, scale: 2 }`. */
export interface Decimal {
  readonly units: bigint;
  /** Decimal places, a whole number from 0 to {@link MAX_SCALE}. */
  readonly scale: number;
}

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

/** Largest scale or power of ten any function works with, so a bad scale cannot cost unbounded memory. */
export const MAX_SCALE = 1000;

/** Internal: not exported from the package. */
export function assertScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) {
    throw new RangeError(`scale must be a whole number from 0 to ${MAX_SCALE}`);
  }
}

/** `10^exponent`. Throws `RangeError` unless the exponent is a whole number from 0 to {@link MAX_SCALE}. */
export function pow10(exponent: number): bigint {
  assertScale(exponent);
  return 10n ** BigInt(exponent);
}

/** Units at `scale` as a plain decimal string with exactly `scale` places: `formatUnits(-5n, 2)` is `-0.05`. */
export function formatUnits(units: bigint, scale: number): string {
  assertScale(scale);
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale === 0 ? '' : `.${digits.slice(digits.length - scale)}`;
  return `${negative ? '-' : ''}${whole}${fraction}`;
}

/** A decimal as a string with exactly `value.scale` places. */
export function formatDecimal(value: Decimal): string {
  return formatUnits(value.units, value.scale);
}

/** The units of `value` at `scale`, or null when that would drop a non-zero digit. Never rounds. */
export function rescaleExact(value: Decimal, scale: number): bigint | null {
  if (scale >= value.scale) return value.units * pow10(scale - value.scale);
  const factor = pow10(value.scale - scale);
  return value.units % factor === 0n ? value.units / factor : null;
}

/** Units at a scale no smaller than the value's own, which is always exact. */
const widen = (value: Decimal, scale: number): bigint => value.units * pow10(scale - value.scale);

/** Compares by value, so `1.5` equals `1.50`. */
export function compareDecimals(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale);
  const left = widen(a, scale);
  const right = widen(b, scale);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Exact sum at the wider of the two scales. */
export function addDecimals(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: widen(a, scale) + widen(b, scale), scale };
}

/** Exact sum at the widest input scale, and at least `minScale`. An empty list is zero. */
export function sumDecimals(values: readonly Decimal[], minScale = 0): Decimal {
  const scale = values.reduce((max, value) => Math.max(max, value.scale), minScale);
  return { units: values.reduce((total, value) => total + widen(value, scale), 0n), scale };
}

/** Drops trailing zero places, but never below `minScale`. */
export function trimDecimal(value: Decimal, minScale: number): Decimal {
  let { units, scale } = value;
  while (scale > minScale && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  return { units, scale };
}

/**
 * The midpoint of two values, exactly. `(a + b) / 2` always terminates one
 * place after the wider input, so no rounding is needed; the extra place is
 * kept only when it is not zero (`10.00`/`30.00` → `20.00`, `10.01`/`10.02` →
 * `10.015`).
 */
export function midpoint(a: Decimal, b: Decimal): Decimal {
  const sum = addDecimals(a, b);
  return trimDecimal({ units: sum.units * 5n, scale: sum.scale + 1 }, sum.scale);
}

/** `numerator / denominator` rounded to a whole number by `mode`. Throws `RangeError` for a zero denominator. */
export function divideUnits(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (denominator === 0n) throw new RangeError('division by zero');
  const n = denominator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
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
    default:
      throw new RangeError(`rounding mode must be one of ${ROUNDING_MODES.join(', ')}`);
  }
  return away ? (negative ? quotient - 1n : quotient + 1n) : quotient;
}

/** `units` at scale `from` as units at scale `to`: exact when `to` is not smaller, otherwise rounded by `mode`. */
export function roundUnits(units: bigint, from: number, to: number, mode: RoundingMode): bigint {
  return to >= from ? units * pow10(to - from) : divideUnits(units, pow10(from - to), mode);
}

export interface DivideOptions {
  /** Places the result has at least; an exact quotient is padded with zeros up to here. */
  minScale: number;
  /** Most places the quotient itself may need. A longer (or endless) quotient is not exact. */
  maxScale: number;
}

/**
 * `a / b` when it terminates within `maxScale` places, otherwise null. Never
 * rounds. The result has the fewest places at or above `minScale`. `minScale`
 * may exceed `maxScale`: it only pads, so `1.00000001 / 1` with `maxScale: 6`
 * is null whatever `minScale` is. Throws `RangeError` when `b` is zero or a
 * scale passes {@link MAX_SCALE}.
 */
export function divideExact(a: Decimal, b: Decimal, options: DivideOptions): Decimal | null {
  const { numerator, denominator } = fraction(a, b);
  for (let scale = 0; scale <= options.maxScale; scale += 1) {
    const scaled = numerator * pow10(scale);
    if (scaled % denominator !== 0n) continue;
    const padded = Math.max(scale, options.minScale);
    return { units: (scaled / denominator) * pow10(padded - scale), scale: padded };
  }
  return null;
}

export interface DivideRoundedOptions extends DivideOptions {
  /** Applied at `maxScale` when the quotient is not exact there. */
  rounding: RoundingMode;
  /** Keep adding places past `maxScale` while a non-zero quotient would round to zero. Default false. */
  keepNonZero?: boolean;
}

/** `a / b` as {@link divideExact} gives it, or rounded at `maxScale` places with `exact: false`. */
export function divideRounded(a: Decimal, b: Decimal, options: DivideRoundedOptions): { value: Decimal; exact: boolean } {
  const exact = divideExact(a, b, options);
  if (exact !== null) return { value: exact, exact: true };
  const { numerator, denominator } = fraction(a, b);
  for (let scale = options.maxScale; ; scale += 1) {
    const units = divideUnits(numerator * pow10(scale), denominator, options.rounding);
    if (units !== 0n || options.keepNonZero !== true) return { value: { units, scale }, exact: false };
  }
}

/** `a / b` as a ratio of whole numbers. */
function fraction(a: Decimal, b: Decimal): { numerator: bigint; denominator: bigint } {
  if (b.units === 0n) throw new RangeError('division by zero');
  const scale = Math.max(a.scale, b.scale);
  return { numerator: widen(a, scale), denominator: widen(b, scale) };
}
