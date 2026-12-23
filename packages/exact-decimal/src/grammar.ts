import { MAX_SCALE, type Decimal } from './arithmetic.ts';

/** The shape of an ISO 4217 code: three capital letters. It does not say that the code exists. */
export const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;

export interface DecimalGrammarOptions {
  /** Accept a leading `-`. Default false. A `+` is never accepted. */
  signed?: boolean;
  /** Accept leading zeros such as `007.50`. Default false. */
  leadingZeros?: boolean;
  /** Most digits before the point, 1 to 1000. Default 30. */
  maxIntegerDigits?: number;
  /** Most digits after the point, 0 to 1000. Default 12. */
  maxFractionDigits?: number;
  /** Most characters in total, sign and point included. Default: no limit beyond the digit limits. */
  maxLength?: number;
}

export interface DecimalGrammar {
  /** The whole grammar as one anchored expression, for a schema library or JSON Schema. */
  readonly pattern: RegExp;
  /** The exact value, or null for anything outside the grammar, including every non-string. */
  parse(value: unknown): Decimal | null;
}

/**
 * Which decimal strings a caller accepts. Every grammar is a plain decimal
 * with digits on both sides of the point (`0`, `12.50`): never an exponent, a
 * `+`, grouping, spaces, `.5` or `1.`. Throws `RangeError` for a limit that is
 * out of range.
 */
export function decimalGrammar(options: DecimalGrammarOptions = {}): DecimalGrammar {
  const { signed = false, leadingZeros = false, maxIntegerDigits = 30, maxFractionDigits = 12, maxLength } = options;
  limit('maxIntegerDigits', maxIntegerDigits, 1);
  limit('maxFractionDigits', maxFractionDigits, 0);
  if (maxLength !== undefined) limit('maxLength', maxLength, 1);
  const length = maxLength === undefined ? '' : `(?=.{1,${maxLength}}$)`;
  const integer = leadingZeros ? `\\d{1,${maxIntegerDigits}}` : `(?:0|[1-9]\\d{0,${maxIntegerDigits - 1}})`;
  const fraction = maxFractionDigits === 0 ? '' : `(?:\\.\\d{1,${maxFractionDigits}})?`;
  const pattern = new RegExp(`^${length}${signed ? '-?' : ''}${integer}${fraction}$`);
  return {
    pattern,
    parse(value) {
      if (typeof value !== 'string' || !pattern.test(value)) return null;
      const point = value.indexOf('.');
      if (point < 0) return { units: BigInt(value), scale: 0 };
      return { units: BigInt(value.slice(0, point) + value.slice(point + 1)), scale: value.length - point - 1 };
    }
  };
}

function limit(name: string, value: number, min: number): void {
  if (!Number.isInteger(value) || value < min || value > MAX_SCALE) {
    throw new RangeError(`${name} must be a whole number from ${min} to ${MAX_SCALE}`);
  }
}
