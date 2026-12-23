/**
 * This package's decimal rules on top of `@formless63/exact-decimal`. Internal:
 * only `ROUNDING_MODES` and `RoundingMode` are exported from the package.
 *
 * A value is a `bigint` count of units at a stated scale: `12.34` at scale 2
 * is `1234n`. Nothing here ever passes through a JavaScript `number`.
 */
import { decimalGrammar, divideUnits as divide, formatUnits as format, pow10, type Decimal, type RoundingMode } from '@formless63/exact-decimal';

export {
  ROUNDING_MODES,
  divideUnits as divide,
  formatUnits as format,
  pow10,
  rescaleExact,
  roundUnits as roundTo,
  type Decimal,
  type RoundingMode
} from '@formless63/exact-decimal';

/** Longest decimal string accepted, so a hostile input cannot cost unbounded work. */
export const MAX_DECIMAL_LENGTH = 64;

/** A plain decimal string (`-12.5`, `0`, `003.10`) or null: no `+`, exponent, spaces or separators. */
export const parseDecimal = decimalGrammar({
  signed: true,
  leadingZeros: true,
  // The total length is the only limit.
  maxIntegerDigits: MAX_DECIMAL_LENGTH,
  maxFractionDigits: MAX_DECIMAL_LENGTH,
  maxLength: MAX_DECIMAL_LENGTH
}).parse;

/** `amount × percent / 100`, at the amount's scale, rounded by `mode`. */
export function percentOf(amount: bigint, percent: Decimal, mode: RoundingMode): bigint {
  return divide(amount * percent.units, 100n * pow10(percent.scale), mode);
}

/** `part / whole × 100` as a percentage with `scale` decimals, or null when `whole` is zero. */
export function ratioPercent(part: bigint, whole: bigint, scale: number, mode: RoundingMode): string | null {
  if (whole === 0n) return null;
  return format(divide(part * 100n * pow10(scale), whole, mode), scale);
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
