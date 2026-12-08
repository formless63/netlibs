/**
 * Estimated sale economics: one listing's expected revenue, fees, costs and
 * profit, the price that breaks even or reaches a target, scenarios,
 * sensitivity tables and comparisons of selling plans.
 */
import {
  divide,
  fmt,
  format,
  mul,
  parseDecimal,
  percentOf,
  ratioPercent,
  rescaleExact,
  roundTo,
  sub,
  sum,
  type Decimal,
  type Maybe,
  type RoundingMode
} from './decimal.ts';
import { FEE_CATEGORIES, feeForOrder, readFeeRules, type FeeCategory, type FeeLine, type FeeRule, type ParsedFeeRule } from './fees.ts';
import { Reader, type Currency, type InvalidResult, type Issue, type Quantity } from './input.ts';

/** A named signed amount: a positive cost, or a negative credit or rebate. */
export interface SignedAmount {
  id: string;
  amount: string | null;
}

/** Sales tax charged to the buyer. It is never seller revenue. */
export interface TaxInput {
  amount: string | null;
  /** Who pays it to the tax authority. `marketplace`: collected and remitted by the platform. */
  remittedBy: 'marketplace' | 'seller';
}

/**
 * Sales tax expected on each order: a known `amount`, or a `percent` of the
 * order's `basis` (item revenue, and buyer shipping where it is taxed), which
 * follows the price when a price is solved or varied.
 */
export interface SaleTax {
  remittedBy: 'marketplace' | 'seller';
  amount?: string | null;
  percent?: string | null;
  /** Required with `percent`. */
  basis?: readonly ('items' | 'shipping')[];
}

export interface ExpectedReturns {
  /** Share of orders expected to come back, 0 to 100. */
  percentOfOrders: string | null;
  /** Cost to the seller of one return: return postage, lost fees, refurbishing. */
  costPerReturn: string | null;
}

/**
 * One selling plan: `orders` identical orders of `quantity` units each.
 * Amounts marked "per order" apply to every order.
 */
export interface SaleInput {
  currency: Currency;
  /** Rounding of every derived amount (costs from `unitCost`, fees without their own rounding, ratios). */
  rounding: RoundingMode;
  /** Price of one unit. Give exactly one of `unitPrice` and `bundlePrice`. */
  unitPrice?: string | null;
  /** Price of all `quantity` units of one order together (a bundle or a lot). */
  bundlePrice?: string | null;
  /** Units per order, at least 1. Defaults to 1. */
  quantity?: Quantity | null;
  /** Identical orders, at least 1. Defaults to 1. */
  orders?: Quantity | null;
  /** Seller-funded discount per order; reduces item revenue. */
  discount?: string | null;
  /** Shipping the buyer pays, per order. Revenue. */
  buyerShipping?: string | null;
  /** Sales tax per order. Excluded from revenue and profit; available to fee rules as the `tax` basis. */
  tax?: SaleTax;
  /** Postage the seller pays, per order. */
  shippingCost?: string | null;
  packaging?: string | null;
  handling?: string | null;
  /** Other per-order costs (positive) and credits (negative). */
  otherCosts?: readonly SignedAmount[];
  fees?: readonly FeeRule[];
  /** Cost basis per unit; may carry more decimals than the currency. Give this or `costBasis`. */
  unitCost?: string | null;
  /** Cost basis of every unit in the plan together. */
  costBasis?: string | null;
  expectedReturns?: ExpectedReturns;
  /** Decimal places of percentages in the result. Defaults to 2. */
  ratioScale?: number;
}

export interface SaleFigures {
  currency: string;
  price: { kind: 'unit' | 'bundle'; amount: string | null };
  /** `quantity × orders`. */
  units: string | null;
  orders: string | null;
  revenue: {
    /** Item revenue after discounts, all orders. */
    items: string | null;
    shipping: string | null;
    /** `items + shipping`. */
    gross: string | null;
  };
  tax: { amount: string | null; remittedBy: 'marketplace' | 'seller'; sellerPayable: string | null } | null;
  fees: { total: string | null; byCategory: Record<FeeCategory, string | null>; lines: FeeLine[] };
  /** `revenue.gross − fees.total`: what the platform pays out, before the seller's own costs. */
  netProceeds: string | null;
  sellingCosts: {
    shipping: string | null;
    packaging: string | null;
    handling: string | null;
    other: string | null;
    expectedReturns: string | null;
    total: string | null;
  };
  costBasis: string | null;
  /** `netProceeds − sellingCosts.total − costBasis`. */
  profit: string | null;
  profitPerUnit: string | null;
  /** `profit / revenue.gross × 100`; null when revenue is zero. */
  marginPercent: string | null;
  /** `profit / costBasis × 100`; null when the cost basis is zero or negative. */
  roiPercent: string | null;
}

export type SaleEstimate = ({ status: 'complete' | 'incomplete'; missing: string[]; warnings: Issue[] } & SaleFigures) | InvalidResult;

// ------------------------------------------------------------------ reading

interface Plan {
  reader: Reader;
  scale: number;
  rounding: RoundingMode;
  ratioScale: number;
  priceKind: 'unit' | 'bundle';
  pricePath: string;
  price: Maybe;
  quantity: Maybe;
  orders: Maybe;
  discount: Maybe;
  buyerShipping: Maybe;
  tax: { kind: 'amount'; amount: Maybe } | { kind: 'percent'; percent: Decimal | null; items: boolean; shipping: boolean };
  remittedBy: 'marketplace' | 'seller' | null;
  shippingCost: Maybe;
  packaging: Maybe;
  handling: Maybe;
  other: Maybe;
  fees: ParsedFeeRule[];
  cost: { kind: 'unit'; unit: Decimal | null } | { kind: 'total'; total: Maybe };
  returns: { percent: Decimal | null; cost: Maybe } | null;
}

function readSale(input: SaleInput, r = new Reader()): Plan {
  r.context(input.currency, input.rounding);
  const ratioScale = input.ratioScale ?? 2;
  if (!Number.isInteger(ratioScale) || ratioScale < 0 || ratioScale > 12) r.issue('ratioScale', 'out_of_range', 'expected an integer from 0 to 12');

  const hasUnit = input.unitPrice !== undefined;
  const hasBundle = input.bundlePrice !== undefined;
  if (hasUnit && hasBundle) r.issue('bundlePrice', 'conflict', 'give unitPrice or bundlePrice, not both');
  const priceKind = hasBundle && !hasUnit ? 'bundle' : 'unit';
  const pricePath = priceKind === 'bundle' ? 'bundlePrice' : 'unitPrice';
  const price = r.money(pricePath, priceKind === 'bundle' ? input.bundlePrice : input.unitPrice, { absent: 'missing' });

  let tax: Plan['tax'] = { kind: 'amount', amount: 0n };
  let remittedBy: Plan['remittedBy'] = null;
  if (input.tax !== undefined) {
    if (input.tax.percent !== undefined && input.tax.amount !== undefined) r.issue('tax.percent', 'conflict', 'give amount or percent, not both');
    if (input.tax.percent !== undefined) {
      const basis = input.tax.basis ?? [];
      if (basis.length === 0 || basis.some((part) => part !== 'items' && part !== 'shipping')) {
        r.issue('tax.basis', 'out_of_range', 'a tax percentage needs a basis of items and/or shipping');
      }
      tax = {
        kind: 'percent',
        percent: r.percent('tax.percent', input.tax.percent, { min: 0n, max: 100n }),
        items: basis.includes('items'),
        shipping: basis.includes('shipping')
      };
    } else tax = { kind: 'amount', amount: r.money('tax.amount', input.tax.amount, { absent: 'missing' }) };
    if (input.tax.remittedBy !== 'marketplace' && input.tax.remittedBy !== 'seller') {
      r.issue('tax.remittedBy', 'out_of_range', 'expected marketplace or seller');
    } else remittedBy = input.tax.remittedBy;
  }

  let cost: Plan['cost'];
  if (input.unitCost !== undefined && input.costBasis !== undefined) {
    r.issue('costBasis', 'conflict', 'give unitCost or costBasis, not both');
    cost = { kind: 'total', total: null };
  } else if (input.unitCost !== undefined) {
    let unit: Decimal | null = null;
    if (input.unitCost === null) r.unknown('unitCost');
    else {
      unit = r.decimal('unitCost', input.unitCost);
      if (unit !== null && unit.units < 0n) unit = r.issue('unitCost', 'negative', 'must not be negative');
    }
    cost = { kind: 'unit', unit };
  } else {
    cost = { kind: 'total', total: r.money('costBasis', input.costBasis, { signed: true, absent: 'missing' }) };
  }

  let returns: Plan['returns'] = null;
  if (input.expectedReturns !== undefined) {
    returns = {
      percent: r.percent('expectedReturns.percentOfOrders', input.expectedReturns.percentOfOrders, { min: 0n, max: 100n }),
      cost: r.money('expectedReturns.costPerReturn', input.expectedReturns.costPerReturn, { absent: 'missing' })
    };
  }

  let other: Maybe = 0n;
  const otherIds = new Set<string>();
  (input.otherCosts ?? []).forEach((item, index) => {
    r.id(`otherCosts[${index}].id`, item.id, otherIds);
    other = sum(other, r.money(`otherCosts[${index}].amount`, item.amount, { signed: true, absent: 'missing' }));
  });

  return {
    reader: r,
    scale: r.scale,
    rounding: r.rounding,
    ratioScale,
    priceKind,
    pricePath,
    price,
    quantity: r.quantity('quantity', input.quantity, 1n, 1n),
    orders: r.quantity('orders', input.orders, 1n, 1n),
    discount: r.money('discount', input.discount),
    buyerShipping: r.money('buyerShipping', input.buyerShipping),
    tax,
    remittedBy,
    shippingCost: r.money('shippingCost', input.shippingCost),
    packaging: r.money('packaging', input.packaging),
    handling: r.money('handling', input.handling),
    other,
    fees: readFeeRules(r, input.fees),
    cost,
    returns
  };
}

// ---------------------------------------------------------------- computing

interface Raw {
  price: Maybe;
  units: Maybe;
  items: Maybe;
  shipping: Maybe;
  gross: Maybe;
  tax: Maybe;
  fees: { rule: ParsedFeeRule; amount: Maybe }[];
  feeTotal: Maybe;
  netProceeds: Maybe;
  selling: { shipping: Maybe; packaging: Maybe; handling: Maybe; other: Maybe; returns: Maybe; total: Maybe };
  costBasis: Maybe;
  profit: Maybe;
}

function compute(plan: Plan, price: Maybe): Raw {
  const { quantity: q, orders: n } = plan;
  const itemsPerOrder = sub(plan.priceKind === 'unit' ? mul(price, q) : price, plan.discount);
  let tax: Maybe;
  if (plan.tax.kind === 'amount') tax = plan.tax.amount;
  else {
    const taxable = sum(plan.tax.items ? itemsPerOrder : 0n, plan.tax.shipping ? plan.buyerShipping : 0n);
    tax = plan.tax.percent === null || taxable === null ? null : percentOf(taxable > 0n ? taxable : 0n, plan.tax.percent, plan.rounding);
  }
  const base = { items: itemsPerOrder, shipping: plan.buyerShipping, tax, units: q };
  const fees = plan.fees.map((rule) => ({ rule, amount: mul(feeForOrder(rule, base), n) }));
  const feeTotal = sum(...fees.map((fee) => fee.amount));
  const items = mul(itemsPerOrder, n);
  const shipping = mul(plan.buyerShipping, n);
  const gross = sum(items, shipping);
  const units = mul(q, n);

  let costBasis: Maybe;
  if (plan.cost.kind === 'total') costBasis = plan.cost.total;
  else {
    const unit = plan.cost.unit;
    costBasis = unit === null || units === null ? null : roundTo(unit.units * units, unit.scale, plan.scale, plan.rounding);
  }
  let returns: Maybe = 0n;
  if (plan.returns !== null) {
    const { percent, cost } = plan.returns;
    const all = mul(cost, n);
    returns = percent === null || all === null ? null : percentOf(all, percent, plan.rounding);
  }
  const selling = {
    shipping: mul(plan.shippingCost, n),
    packaging: mul(plan.packaging, n),
    handling: mul(plan.handling, n),
    other: mul(plan.other, n),
    returns,
    total: null as Maybe
  };
  selling.total = sum(selling.shipping, selling.packaging, selling.handling, selling.other, selling.returns);
  const netProceeds = sub(gross, feeTotal);
  const profit = sub(sub(netProceeds, selling.total), costBasis);
  return { price, units, items, shipping, gross, tax: mul(tax, n), fees, feeTotal, netProceeds, selling, costBasis, profit };
}

function figures(plan: Plan, raw: Raw): SaleFigures {
  const s = plan.scale;
  const byCategory = Object.fromEntries(FEE_CATEGORIES.map((category) => [category, 0n as Maybe])) as Record<FeeCategory, Maybe>;
  for (const fee of raw.fees) byCategory[fee.rule.category] = sum(byCategory[fee.rule.category], fee.amount);
  const ratio = (part: Maybe, whole: Maybe, positiveOnly: boolean): string | null =>
    part === null || whole === null || (positiveOnly && whole <= 0n) ? null : ratioPercent(part, whole, plan.ratioScale, plan.rounding);
  return {
    currency: plan.reader.currencyCode,
    price: { kind: plan.priceKind, amount: fmt(raw.price, s) },
    units: raw.units === null ? null : raw.units.toString(),
    orders: plan.orders === null ? null : plan.orders.toString(),
    revenue: { items: fmt(raw.items, s), shipping: fmt(raw.shipping, s), gross: fmt(raw.gross, s) },
    tax:
      plan.remittedBy === null
        ? null
        : { amount: fmt(raw.tax, s), remittedBy: plan.remittedBy, sellerPayable: plan.remittedBy === 'seller' ? fmt(raw.tax, s) : format(0n, s) },
    fees: {
      total: fmt(raw.feeTotal, s),
      byCategory: Object.fromEntries(FEE_CATEGORIES.map((category) => [category, fmt(byCategory[category], s)])) as Record<FeeCategory, string | null>,
      lines: raw.fees.map((fee) => ({ id: fee.rule.id, category: fee.rule.category, amount: fmt(fee.amount, s) }))
    },
    netProceeds: fmt(raw.netProceeds, s),
    sellingCosts: {
      shipping: fmt(raw.selling.shipping, s),
      packaging: fmt(raw.selling.packaging, s),
      handling: fmt(raw.selling.handling, s),
      other: fmt(raw.selling.other, s),
      expectedReturns: fmt(raw.selling.returns, s),
      total: fmt(raw.selling.total, s)
    },
    costBasis: fmt(raw.costBasis, s),
    profit: fmt(raw.profit, s),
    profitPerUnit: raw.profit === null || raw.units === null ? null : format(divide(raw.profit, raw.units, plan.rounding), s),
    marginPercent: ratio(raw.profit, raw.gross, false),
    roiPercent: ratio(raw.profit, raw.costBasis, true)
  };
}

function finish(plan: Plan, raw: Raw): SaleEstimate {
  const r = plan.reader;
  if (raw.items !== null && raw.items < 0n) r.issue('discount', 'conflict', 'the discount exceeds the item price');
  if (r.issues.length > 0) return r.invalid();
  const warnings: Issue[] = [];
  if (raw.profit !== null && raw.profit < 0n) warnings.push({ path: 'profit', code: 'negative', message: 'the plan loses money' });
  return { status: r.missing.length === 0 ? 'complete' : 'incomplete', missing: r.missing, warnings, ...figures(plan, raw) };
}

/**
 * Expected economics of one selling plan.
 *
 * Revenue is item revenue (after discounts) plus buyer-paid shipping; sales
 * tax is reported separately and never counted as revenue. Fees come only
 * from the rules given. `null` inputs make dependent figures `null` and the
 * result `incomplete`.
 */
export function estimateSale(input: SaleInput): SaleEstimate {
  const plan = readSale(input);
  return finish(plan, compute(plan, plan.price));
}

// ----------------------------------------------------------- price solving

/** What a solved price must reach: a profit amount, or a margin or ROI percentage. */
export type PriceTarget = { profit: string } | { marginPercent: string } | { roiPercent: string };

export type PriceSolution =
  | {
      status: 'complete' | 'incomplete';
      missing: string[];
      currency: string;
      kind: 'unit' | 'bundle';
      /**
       * The lowest price, in whole currency units of the smallest denomination,
       * at which the target is met while one unit less misses it. Null when
       * incomplete or unreachable.
       */
      price: string | null;
      /** False when no price meets the target (percentage fees and the target leave nothing). */
      reachable: boolean | null;
      /** The full estimate at `price`. */
      estimate: SaleEstimate | null;
    }
  | InvalidResult;

/** Search ceiling: about 1.27 × 10^30 of the smallest unit. */
const SEARCH_LIMIT = 2n ** 100n;

/**
 * The lowest price (per unit, or per bundle when the input uses
 * `bundlePrice`) at which the plan reaches `target`, everything else held as
 * given. The input's own price is ignored and may be `null`.
 *
 * The result is exact on the currency's grid: at `price` the target is met,
 * and at `price` minus the smallest unit it is not.
 */
export function targetPrice(input: SaleInput, target: PriceTarget): PriceSolution {
  const plan = readSale(input);
  const r = plan.reader;
  const index = r.missing.indexOf(plan.pricePath);
  if (index !== -1) r.missing.splice(index, 1);

  let meets: ((raw: Raw) => boolean | null) | null = null;
  if ('profit' in target) {
    const goal = r.money('target.profit', target.profit, { signed: true, absent: 'missing' });
    if (goal !== null) meets = (raw) => (raw.profit === null ? null : raw.profit >= goal);
  } else if ('marginPercent' in target) {
    const goal = r.percent('target.marginPercent', target.marginPercent, { max: 100n });
    if (goal !== null) {
      const scaleFactor = 10n ** BigInt(goal.scale);
      meets = (raw) =>
        raw.profit === null || raw.gross === null ? null : raw.profit * 100n * scaleFactor >= goal.units * raw.gross && raw.gross > 0n;
    }
  } else if ('roiPercent' in target) {
    const goal = r.percent('target.roiPercent', target.roiPercent);
    if (goal !== null) {
      const scaleFactor = 10n ** BigInt(goal.scale);
      meets = (raw) =>
        raw.profit === null || raw.costBasis === null ? null : raw.profit * 100n * scaleFactor >= goal.units * raw.costBasis;
    }
  } else {
    r.issue('target', 'out_of_range', 'expected profit, marginPercent or roiPercent');
  }
  if (r.issues.length > 0 || meets === null) return r.issues.length > 0 ? r.invalid() : incompletePrice(plan);

  const test = (price: bigint): boolean | null => meets!(compute(plan, price));
  const atZero = test(0n);
  if (atZero === null) return incompletePrice(plan);
  let found: bigint | null = 0n;
  if (!atZero) {
    let lo = 0n;
    let hi = 1n;
    while (hi <= SEARCH_LIMIT && test(hi) !== true) {
      lo = hi;
      hi *= 2n;
    }
    if (hi > SEARCH_LIMIT) found = null;
    else {
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if (test(mid) === true) hi = mid;
        else lo = mid;
      }
      found = hi;
    }
  }
  return {
    status: r.missing.length === 0 ? 'complete' : 'incomplete',
    missing: r.missing,
    currency: r.currencyCode,
    kind: plan.priceKind,
    price: fmt(found, plan.scale),
    reachable: found !== null,
    estimate: found === null ? null : finish(plan, compute(plan, found))
  };
}

function incompletePrice(plan: Plan): PriceSolution {
  return {
    status: 'incomplete',
    missing: plan.reader.missing,
    currency: plan.reader.currencyCode,
    kind: plan.priceKind,
    price: null,
    reachable: null,
    estimate: null
  };
}

/** The lowest price at which profit is zero or more. See {@link targetPrice}. */
export function breakEvenPrice(input: SaleInput): PriceSolution {
  return targetPrice(input, { profit: '0' });
}

// ------------------------------------------------------ scenarios and tables

/** Changes to a {@link SaleInput}; the currency, rounding and ratio scale stay those of the base input. */
export type SaleChanges = Partial<Omit<SaleInput, 'currency' | 'rounding' | 'ratioScale'>>;

export interface SaleScenario extends SaleChanges {
  name: string;
  /** Moves the price by this percentage (`"-20"`, `"15"`), rounded with the input's rounding. Applied after other changes. */
  priceChangePercent?: string;
}

export interface NamedEstimate {
  name: string;
  estimate: SaleEstimate;
}

/**
 * The same plan under named variations, typically downside, base and upside:
 *
 * ```ts
 * estimateScenarios(input, [
 *   { name: 'downside', priceChangePercent: '-20' },
 *   { name: 'base' },
 *   { name: 'upside', priceChangePercent: '15', orders: 3 }
 * ]);
 * ```
 */
export function estimateScenarios(input: SaleInput, scenarios: readonly SaleScenario[]): NamedEstimate[] {
  return scenarios.map(({ name, priceChangePercent, ...changes }) => ({
    name,
    estimate: estimateChanged(input, changes, priceChangePercent)
  }));
}

function estimateChanged(input: SaleInput, changes: SaleChanges, priceChangePercent?: string): SaleEstimate {
  const merged: SaleInput = { ...input, ...changes };
  const r = new Reader();
  const changesQuantity = changes.quantity !== undefined || changes.orders !== undefined;
  if (changesQuantity && merged.costBasis !== undefined && changes.costBasis === undefined) {
    r.issue('costBasis', 'conflict', 'costBasis is a total for the base plan; give unitCost to vary quantity');
  }
  if (priceChangePercent !== undefined) {
    const bundle = merged.bundlePrice !== undefined && merged.unitPrice === undefined;
    const key = bundle ? 'bundlePrice' : 'unitPrice';
    const current = merged[key];
    const percent = r.decimal('priceChangePercent', priceChangePercent);
    if (percent !== null && typeof current === 'string') {
      const exponent = input.currency?.exponent;
      const parsed = r.decimal(key, current);
      if (parsed !== null && typeof exponent === 'number' && Number.isInteger(exponent) && exponent >= 0 && exponent <= 4) {
        const units = rescaleExact(parsed, exponent);
        if (units !== null) {
          const hundred = 100n * 10n ** BigInt(percent.scale);
          const changed = divide(units * (hundred + percent.units), hundred, input.rounding);
          if (changed < 0n) r.issue('priceChangePercent', 'out_of_range', 'the changed price would be negative');
          else merged[key] = format(changed, exponent);
        }
      }
    }
  }
  const plan = readSale(merged, r);
  return finish(plan, compute(plan, plan.price));
}

export interface PriceRange {
  from: string;
  to: string;
  /** Positive step between prices. */
  step: string;
}

export type SensitivityResult<Key extends string> =
  | { status: 'complete' | 'incomplete'; rows: ({ [K in Key]: string } & { estimate: SaleEstimate })[] }
  | InvalidResult;

const MAX_ROWS = 1001;

/** The plan at each price from `from` to `to` inclusive (at most 1001 rows). */
export function priceSensitivity(input: SaleInput, range: PriceRange): SensitivityResult<'price'> {
  const r = new Reader();
  r.context(input.currency, input.rounding);
  const from = r.money('range.from', range.from, { absent: 'missing' });
  const to = r.money('range.to', range.to, { absent: 'missing' });
  const step = r.money('range.step', range.step, { absent: 'missing' });
  if (step !== null && step <= 0n) r.issue('range.step', 'out_of_range', 'must be positive');
  if (from !== null && to !== null && from > to) r.issue('range.to', 'out_of_range', 'must not be below from');
  if (r.issues.length === 0 && r.missing.length > 0) r.issue(r.missing[0]!, 'out_of_range', 'a range needs known bounds');
  if (from !== null && to !== null && step !== null && step > 0n && (to - from) / step + 1n > BigInt(MAX_ROWS)) {
    r.issue('range.step', 'too_many_rows', `at most ${MAX_ROWS} rows`);
  }
  if (r.issues.length > 0) return r.invalid();
  const key = input.bundlePrice !== undefined && input.unitPrice === undefined ? 'bundlePrice' : 'unitPrice';
  const rows: { price: string; estimate: SaleEstimate }[] = [];
  for (let price = from!; price <= to!; price += step!) {
    const text = format(price, r.scale);
    rows.push({ price: text, estimate: estimateChanged(input, { [key]: text }) });
  }
  return { status: summary(rows.map((row) => row.estimate)), rows };
}

/**
 * The plan at each quantity: `vary: 'orders'` sells that many separate orders
 * of the input's `quantity`; `vary: 'quantity'` puts that many units in each
 * order. Needs `unitCost` rather than a total `costBasis`.
 */
export function quantitySensitivity(
  input: SaleInput,
  options: { quantities: readonly Quantity[]; vary: 'orders' | 'quantity' }
): SensitivityResult<'quantity'> {
  const r = new Reader();
  if (options.vary !== 'orders' && options.vary !== 'quantity') r.issue('vary', 'out_of_range', 'expected orders or quantity');
  if (options.quantities.length > MAX_ROWS) r.issue('quantities', 'too_many_rows', `at most ${MAX_ROWS} rows`);
  if (r.issues.length > 0) return r.invalid();
  const rows = options.quantities.map((quantity) => ({
    quantity: String(quantity),
    estimate: estimateChanged(input, { [options.vary]: quantity })
  }));
  return { status: summary(rows.map((row) => row.estimate)), rows };
}

function summary(estimates: SaleEstimate[]): 'complete' | 'incomplete' {
  return estimates.every((estimate) => estimate.status === 'complete') ? 'complete' : 'incomplete';
}

export interface SaleOption {
  name: string;
  input: SaleInput;
}

export type SaleComparison =
  | {
      status: 'complete' | 'incomplete';
      currency: string;
      options: (NamedEstimate & { /** `profit` minus the first option's profit. */ profitVsFirst: string | null })[];
      /** Names of options with a known profit, highest profit first (ties keep input order). */
      ranking: string[];
    }
  | InvalidResult;

/**
 * Compares selling plans in one currency: individual sales against a bundle
 * against selling the whole lot, or any other alternatives.
 */
export function compareSales(options: readonly SaleOption[]): SaleComparison {
  const r = new Reader();
  if (options.length === 0) r.issue('options', 'out_of_range', 'expected at least one option');
  const first = options[0]?.input.currency;
  options.forEach((option, index) => {
    const currency = option.input.currency;
    if (currency?.code !== first?.code || currency?.exponent !== first?.exponent) {
      r.issue(`options[${index}].input.currency`, 'currency_mismatch', 'every option must use the same currency and exponent');
    }
  });
  if (r.issues.length > 0) return r.invalid();
  const estimates = options.map((option) => ({ name: option.name, estimate: estimateSale(option.input) }));
  const issues = estimates.flatMap(({ estimate }, index) =>
    estimate.status === 'invalid' ? estimate.issues.map((issue) => ({ ...issue, path: `options[${index}].input.${issue.path}` })) : []
  );
  if (issues.length > 0) return { status: 'invalid', issues };
  const scale = first!.exponent;
  const profit = (estimate: SaleEstimate): Maybe => {
    const parsed = estimate.status === 'invalid' ? null : parseDecimal(estimate.profit);
    return parsed === null ? null : rescaleExact(parsed, scale);
  };
  const base = profit(estimates[0]!.estimate);
  const ranked = estimates
    .map(({ name, estimate }, index) => ({ name, index, profit: profit(estimate) }))
    .filter((entry): entry is { name: string; index: number; profit: bigint } => entry.profit !== null)
    .sort((a, b) => (a.profit === b.profit ? a.index - b.index : a.profit > b.profit ? -1 : 1));
  return {
    status: summary(estimates.map((entry) => entry.estimate)),
    currency: first!.code,
    options: estimates.map((entry) => ({ ...entry, profitVsFirst: fmt(sub(profit(entry.estimate), base), scale) })),
    ranking: ranked.map((entry) => entry.name)
  };
}
