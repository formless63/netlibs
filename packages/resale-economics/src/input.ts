/**
 * Shared public types and the internal input reader.
 *
 * Every calculator reads its input through one {@link Reader}, which applies
 * the package's three-way convention for optional figures:
 *
 * - a decimal string is a known amount;
 * - `null` is unknown: recorded in `missing`, and every figure that depends on
 *   it becomes `null`;
 * - an omitted property does not apply and counts as zero (only where the
 *   property is documented as optional).
 *
 * Anything else (a number, `"1e3"`, too many decimals, a negative where none
 * is allowed) is an {@link Issue} and makes the whole result `invalid`.
 */
import { CURRENCY_CODE_PATTERN } from '@formless63/exact-decimal';

import { MAX_DECIMAL_LENGTH, ROUNDING_MODES, parseDecimal, rescaleExact, type Decimal, type RoundingMode } from './decimal.ts';

export type { RoundingMode } from './decimal.ts';
export { ROUNDING_MODES } from './decimal.ts';

/** A currency and its number of decimal places (`USD` 2, `JPY` 0, `KWD` 3). */
export interface Currency {
  /** Three upper-case letters. Compared verbatim; nothing is ever converted. */
  code: string;
  /** Decimal places of the currency's smallest unit, 0 to 4. */
  exponent: number;
}

/**
 * A whole number of units: a safe non-negative integer, or a string of digits
 * for counts beyond `Number.MAX_SAFE_INTEGER`.
 */
export type Quantity = number | string;

export const ISSUE_CODES = [
  'not_decimal',
  'too_precise',
  'negative',
  'not_integer',
  'out_of_range',
  'currency_mismatch',
  'unknown_rounding',
  'zero_weight',
  'conflict',
  'duplicate_id',
  'unknown_reference',
  'too_many_rows',
  'not_certified'
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];

/** Why an input was refused. `path` names the property, e.g. `lines[2].weight`. */
export interface Issue {
  path: string;
  code: IssueCode;
  message: string;
}

/** The result of any calculator whose input could not be used. No figures are returned. */
export interface InvalidResult {
  status: 'invalid';
  issues: Issue[];
}

/** Thrown only by the low-level helpers (`allocate`, `costBasisForUnits`) for unusable arguments. */
export class ResaleEconomicsError extends Error {
  readonly kind = 'invalid_input' as const;
  readonly code: IssueCode;
  readonly path: string;
  constructor(issue: Issue) {
    super(`${issue.path}: ${issue.message}`);
    this.name = 'ResaleEconomicsError';
    this.code = issue.code;
    this.path = issue.path;
  }
}

const DIGITS = /^\d+$/;

export interface MoneyOptions {
  /** Allow a negative amount (credits, rebates, discounts). */
  signed?: boolean;
  /** Value for an omitted property; `'missing'` treats omission like `null`. Defaults to `0n`. */
  absent?: bigint | 'missing';
}

/** Collects `missing` paths and `issues` while converting inputs to scaled `bigint`. */
export class Reader {
  readonly missing: string[] = [];
  readonly issues: Issue[] = [];
  scale = 0;
  currencyCode = '';
  rounding: RoundingMode = 'half-up';

  issue(path: string, code: IssueCode, message: string): null {
    this.issues.push({ path, code, message });
    return null;
  }

  unknown(path: string): null {
    if (!this.missing.includes(path)) this.missing.push(path);
    return null;
  }

  /** Reads `currency` and `rounding`, which every calculator needs. */
  context(currency: unknown, rounding: unknown): void {
    const c = currency as Partial<Currency> | null | undefined;
    if (typeof c !== 'object' || c === null || typeof c.code !== 'string' || !CURRENCY_CODE_PATTERN.test(c.code)) {
      this.issue('currency.code', 'out_of_range', 'expected three upper-case letters');
    } else this.currencyCode = c.code;
    const exponent = c?.exponent;
    if (typeof exponent !== 'number' || !Number.isInteger(exponent) || exponent < 0 || exponent > 4) {
      this.issue('currency.exponent', 'out_of_range', 'expected an integer from 0 to 4');
      // Keep reading at a fine scale so the one real issue is not buried under `too_precise` echoes.
      this.scale = 12;
    } else this.scale = exponent;
    this.rounding = this.roundingMode('rounding', rounding) ?? 'half-up';
  }

  roundingMode(path: string, value: unknown): RoundingMode | null {
    if (typeof value === 'string' && (ROUNDING_MODES as readonly string[]).includes(value)) return value as RoundingMode;
    return this.issue(path, 'unknown_rounding', `expected one of ${ROUNDING_MODES.join(', ')}`);
  }

  /** A stated currency on a nested object must match the calculation's currency. */
  sameCurrency(path: string, value: unknown): void {
    if (value === undefined) return;
    if (value !== this.currencyCode) {
      this.issue(path, 'currency_mismatch', `expected ${this.currencyCode}; convert amounts before passing them in`);
    }
  }

  /** A decimal amount in the calculation's currency, as units at `scale` (default: the currency's). */
  money(path: string, value: unknown, options: MoneyOptions & { scale?: number } = {}): bigint | null {
    if (value === undefined) {
      const absent = options.absent ?? 0n;
      return absent === 'missing' ? this.unknown(path) : absent;
    }
    if (value === null) return this.unknown(path);
    const parsed = this.decimal(path, value);
    if (parsed === null) return null;
    if (!options.signed && parsed.units < 0n) return this.issue(path, 'negative', 'must not be negative');
    const scale = options.scale ?? this.scale;
    const units = rescaleExact(parsed, scale);
    if (units === null) return this.issue(path, 'too_precise', `has more than ${scale} decimal places`);
    return units;
  }

  /** Any plain decimal string. */
  decimal(path: string, value: unknown): Decimal | null {
    const parsed = parseDecimal(value);
    if (parsed === null) {
      return this.issue(
        path,
        'not_decimal',
        `expected a plain decimal string of at most ${MAX_DECIMAL_LENGTH} characters (numbers are refused)`
      );
    }
    return parsed;
  }

  /** A percentage as a decimal string (`"12.5"` is 12.5 %), within `[min, max]` when given. */
  percent(path: string, value: unknown, range: { min?: bigint; max?: bigint } = {}): Decimal | null {
    if (value === null || value === undefined) return this.unknown(path);
    const parsed = this.decimal(path, value);
    if (parsed === null) return null;
    const scale = BigInt(parsed.scale);
    if (range.min !== undefined && parsed.units < range.min * 10n ** scale) {
      return this.issue(path, 'out_of_range', `must be at least ${range.min}`);
    }
    if (range.max !== undefined && parsed.units > range.max * 10n ** scale) {
      return this.issue(path, 'out_of_range', `must be at most ${range.max}`);
    }
    return parsed;
  }

  /** A whole count of at least `min`; `absent` applies when the property is omitted. */
  quantity(path: string, value: unknown, min: bigint, absent?: bigint): bigint | null {
    if (value === undefined) return absent ?? this.unknown(path);
    if (value === null) return this.unknown(path);
    let units: bigint | null = null;
    if (typeof value === 'number' && Number.isSafeInteger(value)) units = BigInt(value);
    else if (typeof value === 'string' && value.length <= MAX_DECIMAL_LENGTH && DIGITS.test(value)) units = BigInt(value);
    if (units === null) return this.issue(path, 'not_integer', 'expected a whole number (a safe integer or a string of digits)');
    if (units < min) return this.issue(path, 'out_of_range', `must be at least ${min}`);
    return units;
  }

  /** Names a hostile value without calling into it: the string itself, or its type. */
  static describe(value: unknown): string {
    return typeof value === 'string' ? value : typeof value;
  }

  /** A plain object, or null with an issue. */
  object(path: string, value: unknown): Record<string, unknown> | null {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    return this.issue(path, 'out_of_range', 'expected an object');
  }

  /** The objects of an optional array (omitted is empty), each with its path. Other elements are issues. */
  objects(path: string, value: unknown): { item: Record<string, unknown>; path: string; index: number }[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      this.issue(path, 'out_of_range', 'expected an array');
      return [];
    }
    const out: { item: Record<string, unknown>; path: string; index: number }[] = [];
    value.forEach((element: unknown, index) => {
      const item = this.object(`${path}[${index}]`, element);
      if (item !== null) out.push({ item, path: `${path}[${index}]`, index });
    });
    return out;
  }

  /** Decimal places of percentages: omitted is 2. */
  ratioScale(value: unknown): number {
    if (value === undefined) return 2;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 12) {
      this.issue('ratioScale', 'out_of_range', 'expected an integer from 0 to 12');
      return 2;
    }
    return value;
  }

  /** A non-empty string id that is unique within `seen`. */
  id(path: string, value: unknown, seen: Set<string>): string {
    if (typeof value !== 'string' || value.length === 0) {
      this.issue(path, 'out_of_range', 'expected a non-empty string');
      return '';
    }
    if (seen.has(value)) this.issue(path, 'duplicate_id', `"${value}" is used twice`);
    seen.add(value);
    return value;
  }

  invalid(): InvalidResult {
    return { status: 'invalid', issues: this.issues };
  }
}

/** Throws the first issue of a low-level helper, which has no notion of unknown: a missing value is refused too. */
export function throwIfIssues(reader: Reader): void {
  const first = reader.issues[0];
  if (first !== undefined) throw new ResaleEconomicsError(first);
  const missing = reader.missing[0];
  if (missing !== undefined) throw new ResaleEconomicsError({ path: missing, code: 'out_of_range', message: 'is required' });
}
