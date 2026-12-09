/**
 * Caller-supplied fee rules. Nothing here knows any marketplace's schedule.
 */
import { divide, format, percentOf, type Decimal, type Maybe, type RoundingMode } from './decimal.ts';
import { Reader, type Currency, type InvalidResult, type Quantity } from './input.ts';

export const FEE_CATEGORIES = ['marketplace', 'payment', 'advertising', 'shipping', 'other'] as const;
export type FeeCategory = (typeof FEE_CATEGORIES)[number];

export const FEE_BASIS_PARTS = ['items', 'shipping', 'tax'] as const;
/**
 * What a percentage fee is charged on: `items` (item revenue after seller
 * discounts), `shipping` (what the buyer paid for shipping), `tax` (sales tax
 * charged to the buyer, when the fee is charged on the tax-inclusive total).
 */
export type FeeBasisPart = (typeof FEE_BASIS_PARTS)[number];

/**
 * One fee, as the platform states it. Each application charges
 * `round(basis × percent / 100) + fixed`, then raises it to `minimum` and
 * lowers it to `maximum`.
 */
export interface FeeRule {
  /** Unique among the rules, e.g. `"final-value"`. */
  id: string;
  category: FeeCategory;
  /** Percentage of the basis (`"13.25"`), 0 to 100. `null` is an unknown rate. */
  percent?: string | null;
  /** Required when `percent` is given. */
  basis?: readonly FeeBasisPart[];
  /** Fixed amount per application (`"0.30"`). `null` is unknown. */
  fixed?: string | null;
  /** `order` (default): once per order on the order's basis. `unit`: once per unit on that unit's share of the basis. */
  per?: 'order' | 'unit';
  /** Lowest fee per application. `null` is unknown. */
  minimum?: string | null;
  /** Highest fee per application. `null` is unknown. */
  maximum?: string | null;
  /** Rounding of the percentage part. Defaults to the calculation's rounding. */
  rounding?: RoundingMode;
  /** When given, must equal the calculation's currency. */
  currency?: string;
}

/** A fee rule read into units. `null` is unknown; `undefined` does not apply. */
export interface ParsedFeeRule {
  id: string;
  category: FeeCategory;
  percent: Decimal | null | undefined;
  basis: ReadonlySet<FeeBasisPart>;
  fixed: Maybe;
  per: 'order' | 'unit';
  minimum: Maybe | undefined;
  maximum: Maybe | undefined;
  rounding: RoundingMode;
}

/** Most fee rules one calculation takes; each one adds work to every price a solver checks. */
export const MAX_FEE_RULES = 100;

export function readFeeRules(r: Reader, rules: unknown, path = 'fees'): ParsedFeeRule[] {
  if (Array.isArray(rules) && rules.length > MAX_FEE_RULES) {
    r.issue(path, 'too_many_rows', `at most ${MAX_FEE_RULES} fee rules`);
    return [];
  }
  const ids = new Set<string>();
  return r.objects(path, rules).map(({ item: rule, path: at }) => {
    const id = r.id(`${at}.id`, rule.id, ids);
    const category = rule.category as FeeCategory;
    if (!(FEE_CATEGORIES as readonly unknown[]).includes(category)) {
      r.issue(`${at}.category`, 'out_of_range', `expected one of ${FEE_CATEGORIES.join(', ')}`);
    }
    r.sameCurrency(`${at}.currency`, rule.currency);
    const percent = rule.percent === undefined ? undefined : r.percent(`${at}.percent`, rule.percent, { min: 0n, max: 100n });
    const basis = new Set<FeeBasisPart>();
    if (rule.basis !== undefined) {
      if (!Array.isArray(rule.basis)) r.issue(`${at}.basis`, 'out_of_range', 'expected an array');
      else {
        for (const part of rule.basis as unknown[]) {
          if ((FEE_BASIS_PARTS as readonly unknown[]).includes(part)) basis.add(part as FeeBasisPart);
          else r.issue(`${at}.basis`, 'out_of_range', `expected parts of ${FEE_BASIS_PARTS.join(', ')}`);
        }
      }
    }
    if (rule.percent !== undefined && basis.size === 0) r.issue(`${at}.basis`, 'out_of_range', 'a percentage fee needs a basis');
    const fixed = r.money(`${at}.fixed`, rule.fixed);
    const minimum = rule.minimum === undefined ? undefined : r.money(`${at}.minimum`, rule.minimum);
    const maximum = rule.maximum === undefined ? undefined : r.money(`${at}.maximum`, rule.maximum);
    if (typeof minimum === 'bigint' && typeof maximum === 'bigint' && minimum > maximum) {
      r.issue(`${at}.minimum`, 'conflict', 'minimum is above maximum');
    }
    const per = rule.per === undefined ? 'order' : rule.per;
    if (per !== 'order' && per !== 'unit') r.issue(`${at}.per`, 'out_of_range', 'expected order or unit');
    const rounding = rule.rounding === undefined ? r.rounding : (r.roundingMode(`${at}.rounding`, rule.rounding) ?? r.rounding);
    return { id, category, percent, basis, fixed, per: per === 'unit' ? 'unit' : 'order', minimum, maximum, rounding };
  });
}

/** Amounts one order's fees are computed from. */
export interface FeeBase {
  items: Maybe;
  shipping: Maybe;
  tax: Maybe;
  units: Maybe;
}

/** One application of a rule to `basis`. A negative basis counts as zero. */
function applyOnce(rule: ParsedFeeRule, basis: Maybe): Maybe {
  if (rule.fixed === null || rule.minimum === null || rule.maximum === null) return null;
  let fee = rule.fixed;
  if (rule.percent !== undefined) {
    if (rule.percent === null || basis === null) return null;
    fee += percentOf(basis > 0n ? basis : 0n, rule.percent, rule.rounding);
  }
  if (rule.minimum !== undefined && fee < rule.minimum) fee = rule.minimum;
  if (rule.maximum !== undefined && fee > rule.maximum) fee = rule.maximum;
  return fee;
}

/** The fee one rule charges on one order. */
export function feeForOrder(rule: ParsedFeeRule, base: FeeBase): Maybe {
  let basis: Maybe = 0n;
  for (const part of rule.basis) {
    const value = base[part];
    basis = basis === null || value === null ? null : basis + value;
  }
  if (rule.per === 'order') return applyOnce(rule, basis);
  if (base.units === null) return null;
  if (base.units === 0n) return 0n;
  if (rule.percent === undefined) {
    const fee = applyOnce(rule, 0n);
    return fee === null ? null : fee * base.units;
  }
  if (basis === null) return null;
  // Split the basis across units by largest remainder: `extra` units carry one more unit of money.
  const clamped = basis > 0n ? basis : 0n;
  const low = divide(clamped, base.units, 'floor');
  const extra = clamped - low * base.units;
  const lowFee = applyOnce(rule, low);
  const highFee = applyOnce(rule, low + 1n);
  if (lowFee === null || highFee === null) return null;
  return lowFee * (base.units - extra) + highFee * extra;
}

export interface FeeAmounts {
  currency: Currency;
  rounding: RoundingMode;
  /** Item revenue after seller discounts. */
  items: string | null;
  shipping?: string | null;
  tax?: string | null;
  /** Units in the order, for `per: 'unit'` rules. Defaults to 1. */
  units?: Quantity | null;
}

export interface FeeLine {
  id: string;
  category: FeeCategory;
  amount: string | null;
}

export type FeeResult =
  | { status: 'complete' | 'incomplete'; missing: string[]; currency: string; total: string | null; fees: FeeLine[] }
  | InvalidResult;

/**
 * The fees a set of rules charges on one order.
 *
 * ```ts
 * calculateFees(
 *   [{ id: 'final-value', category: 'marketplace', percent: '13.25', basis: ['items', 'shipping'], fixed: '0.30' }],
 *   { currency: { code: 'USD', exponent: 2 }, rounding: 'half-up', items: '40.00', shipping: '8.00' }
 * ); // total '6.66'
 * ```
 */
export function calculateFees(rules: readonly FeeRule[], amounts: FeeAmounts): FeeResult {
  const r = new Reader();
  if (r.object('amounts', amounts) === null) return r.invalid();
  r.context(amounts.currency, amounts.rounding);
  const parsed = readFeeRules(r, rules);
  const base: FeeBase = {
    items: r.money('items', amounts.items, { signed: true, absent: 'missing' }),
    shipping: r.money('shipping', amounts.shipping),
    tax: r.money('tax', amounts.tax),
    units: r.quantity('units', amounts.units, 0n, 1n)
  };
  if (r.issues.length > 0) return r.invalid();
  const fees = parsed.map((rule) => ({ rule, amount: feeForOrder(rule, base) }));
  let total: Maybe = 0n;
  for (const { amount } of fees) total = total === null || amount === null ? null : total + amount;
  return {
    status: r.missing.length === 0 && total !== null ? 'complete' : 'incomplete',
    missing: r.missing,
    currency: r.currencyCode,
    total: total === null ? null : format(total, r.scale),
    fees: fees.map(({ rule, amount }) => ({ id: rule.id, category: rule.category, amount: amount === null ? null : format(amount, r.scale) }))
  };
}
