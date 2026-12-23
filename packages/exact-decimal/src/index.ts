/**
 * Exact decimals for money: decimal strings in and out, scaled `bigint` inside.
 * Pure and browser-safe. No value ever passes through a JavaScript `number`,
 * and nothing is rounded unless the caller names a rounding mode.
 */
export {
  CURRENCY_CODE_PATTERN,
  decimalGrammar,
  type DecimalGrammar,
  type DecimalGrammarOptions
} from './grammar.ts';
export {
  MAX_SCALE,
  ROUNDING_MODES,
  addDecimals,
  compareDecimals,
  divideExact,
  divideRounded,
  divideUnits,
  formatDecimal,
  formatUnits,
  midpoint,
  pow10,
  rescaleExact,
  roundUnits,
  sumDecimals,
  trimDecimal,
  type Decimal,
  type DivideOptions,
  type DivideRoundedOptions,
  type RoundingMode
} from './arithmetic.ts';
export { decimalFromMinorUnits, decimalFromNumberText, type DecimalTextOptions } from './text.ts';
