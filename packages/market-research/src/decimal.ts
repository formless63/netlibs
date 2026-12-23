/**
 * This package's decimal rules on top of `@formless63/exact-decimal`. Internal:
 * not exported from the package.
 */
import { decimalGrammar, divideRounded, type Decimal } from '@formless63/exact-decimal';

export {
  addDecimals as add,
  compareDecimals as compare,
  formatDecimal,
  midpoint,
  trimDecimal as trim,
  type Decimal,
} from '@formless63/exact-decimal';

const grammar = decimalGrammar({ signed: false, leadingZeros: false, maxIntegerDigits: 30, maxFractionDigits: 12 });

/**
 * A non-negative decimal string: `0`, `12`, `12.5`, `1234.50`. No sign, exponent, grouping or leading zeros.
 * Its source is part of the published JSON Schemas.
 */
export const DECIMAL_PATTERN = grammar.pattern;

export const parseDecimal = grammar.parse;

/** Places beyond `max(scale, 2)` that `divide` keeps. Lot sizes are at most 1,000,000, so a positive quotient never rounds to zero. */
export const DIVISION_EXTRA_PLACES = 6;

/**
 * Divides by a positive whole number. The quotient is exact when it terminates
 * within `max(value.scale, 2) + DIVISION_EXTRA_PLACES` places, using the fewest
 * places at or above `value.scale`. Otherwise it is rounded half up at that many
 * places and `exact` is false. A positive value never becomes zero: if it
 * would, more places are kept.
 */
export function divide(value: Decimal, divisor: bigint): { value: Decimal; exact: boolean } {
  if (divisor <= 0n) throw new RangeError('divisor must be positive');
  return divideRounded(value, { units: divisor, scale: 0 }, {
    minScale: value.scale,
    maxScale: Math.max(value.scale, 2) + DIVISION_EXTRA_PLACES,
    rounding: 'half-up',
    keepNonZero: true,
  });
}
