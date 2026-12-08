/**
 * Actual transaction economics: what one completed sale earned after fees,
 * shipping, refunds and returns, and how that differs from its estimate.
 */
import { divide, fmt, format, parseDecimal, pow10, ratioPercent, sub, sum, type Decimal, type Maybe, type RoundingMode } from './decimal.ts';
import type { SaleEstimate, SignedAmount, TaxInput } from './estimate.ts';
import { FEE_CATEGORIES, type FeeCategory } from './fees.ts';
import { Reader, type Currency, type InvalidResult, type Issue, type Quantity } from './input.ts';

/** A fee the platform actually charged. Signed: a credit is negative. */
export interface ActualFee {
  id: string;
  category: FeeCategory;
  amount: string | null;
}

/** One refund, with or without a return of goods. */
export interface Refund {
  id: string;
  /** Item revenue refunded to the buyer. */
  items?: string | null;
  /** Buyer-paid shipping refunded. */
  shipping?: string | null;
  /** Sales tax refunded. Never seller money, so it does not change profit. */
  tax?: string | null;
  /** Fees the platform credited back to the seller. */
  feeCredit?: string | null;
  /** Return postage the seller paid. */
  returnShipping?: string | null;
  /** Units the buyer sent back. Omitted is 0 (a partial refund without a return); `null` is unknown. */
  unitsReturned?: Quantity | null;
  /** Required when units came back: true when they return to stock, false when written off. */
  restocked?: boolean;
}

export interface ActualSaleInput {
  currency: Currency;
  /** Rounding of the cost basis of restocked units and of ratios. */
  rounding: RoundingMode;
  /** Units sold, at least 1. */
  quantity: Quantity | null;
  /** What the buyer paid for the items, after discounts. */
  itemRevenue: string | null;
  buyerShipping?: string | null;
  tax?: TaxInput;
  fees?: readonly ActualFee[];
  /** Outbound postage the seller paid. */
  shippingCost?: string | null;
  packaging?: string | null;
  handling?: string | null;
  otherCosts?: readonly SignedAmount[];
  /** Cost basis of all `quantity` units sold, at the currency's precision. Signed. */
  costBasis: string | null;
  refunds?: readonly Refund[];
  /**
   * The estimate made before the sale, for variance. Must be in the same
   * currency; another exponent is fine (variance uses the finer one).
   */
  estimate?: SaleEstimate;
  /** Decimal places of percentages. Defaults to 2. */
  ratioScale?: number;
}

export interface ActualFigures {
  currency: string;
  units: {
    sold: string | null;
    returned: string | null;
    restocked: string | null;
    /** `sold − restocked`: units whose cost basis stays with this sale (kept by buyers or written off). */
    notRestocked: string | null;
  };
  revenue: {
    items: string | null;
    shipping: string | null;
    gross: string | null;
    /** Items and shipping refunded. */
    refunded: string | null;
    /** `gross − refunded`. */
    net: string | null;
  };
  tax: { amount: string | null; refunded: string | null; remittedBy: 'marketplace' | 'seller'; sellerPayable: string | null } | null;
  fees: {
    charged: string | null;
    credited: string | null;
    net: string | null;
    byCategory: Record<FeeCategory, string | null>;
  };
  /**
   * `revenue.net − fees.net`. Sales tax is not in it: when the seller remits
   * tax, the payout also carries `tax.sellerPayable`, which is owed onward.
   */
  netProceeds: string | null;
  sellingCosts: {
    shipping: string | null;
    packaging: string | null;
    handling: string | null;
    returnShipping: string | null;
    other: string | null;
    total: string | null;
  };
  costBasis: {
    sold: string | null;
    /** Basis of restocked units, which goes back to inventory. */
    returnedToInventory: string | null;
    net: string | null;
  };
  /** `netProceeds − sellingCosts.total − costBasis.net`. */
  profit: string | null;
  /** `profit / revenue.net × 100`; null when net revenue is zero. */
  marginPercent: string | null;
  /** `profit / costBasis.net × 100`; null when the net basis is zero or negative. */
  roiPercent: string | null;
  /** `profit / (costBasis.net + fees.net + sellingCosts.total) × 100`; null when that total is zero or negative. */
  roiOnTotalCostPercent: string | null;
  /**
   * Actual minus estimate, with `scale` decimals (the finer of the sale's and
   * the estimate's): `revenue` compares `revenue.net` with the estimate's
   * gross revenue, `costBasis` the net basis. Null without an estimate. A
   * figure the estimate did not know is null and listed in `missing`.
   */
  variance: {
    scale: number;
    revenue: string | null;
    fees: string | null;
    sellingCosts: string | null;
    costBasis: string | null;
    profit: string | null;
  } | null;
}

export type ActualSaleResult = ({ status: 'complete' | 'incomplete'; missing: string[]; warnings: Issue[] } & ActualFigures) | InvalidResult;

interface ReadEstimate {
  scale: number;
  revenue: Decimal | null;
  fees: Decimal | null;
  selling: Decimal | null;
  basis: Decimal | null;
  profit: Decimal | null;
}

function readEstimate(r: Reader, value: unknown, scale: number): ReadEstimate | null {
  const e = r.object('estimate', value);
  if (e === null) return null;
  if (e.status === 'invalid') return r.issue('estimate', 'out_of_range', 'the estimate is invalid');
  if (e.status !== 'complete' && e.status !== 'incomplete') return r.issue('estimate.status', 'out_of_range', 'expected a result of estimateSale');
  if (e.currency !== r.currencyCode) {
    return r.issue('estimate.currency', 'currency_mismatch', `estimate is in ${Reader.describe(e.currency)}, sale in ${r.currencyCode}`);
  }
  let finest = scale;
  const field = (object: unknown, key: string): unknown =>
    typeof object === 'object' && object !== null ? (object as Record<string, unknown>)[key] : undefined;
  const read = (path: string, raw: unknown): Decimal | null => {
    if (raw === null) return r.unknown(`estimate.${path}`);
    const parsed = parseDecimal(raw);
    if (parsed === null) return r.issue(`estimate.${path}`, 'not_decimal', 'expected a result of estimateSale');
    if (parsed.scale > finest) finest = parsed.scale;
    return parsed;
  };
  const read5 = {
    revenue: read('revenue.gross', field(e.revenue, 'gross')),
    fees: read('fees.total', field(e.fees, 'total')),
    selling: read('sellingCosts.total', field(e.sellingCosts, 'total')),
    basis: read('costBasis', e.costBasis),
    profit: read('profit', e.profit)
  };
  return { scale: finest, ...read5 };
}

/**
 * Realized profit of one completed sale, net of refunds and returns.
 *
 * A refund reduces revenue; its fee credit reduces fees; its return postage
 * is a selling cost. Restocked units take their share of the cost basis back
 * to inventory (`C(q) − C(q − r)` with `C(k) = round(costBasis × k / q)`, so
 * the kept and returned shares add up to the basis exactly); units written off
 * keep theirs in this sale. Tax and tax refunds are reported but never
 * touch profit.
 */
export function reconcileSale(input: ActualSaleInput): ActualSaleResult {
  const r = new Reader();
  const i = r.object('input', input);
  if (i === null) return r.invalid();
  r.context(i.currency, i.rounding);
  const s = r.scale;
  const ratioScale = r.ratioScale(i.ratioScale);
  const warnings: Issue[] = [];

  const sold = r.quantity('quantity', i.quantity, 1n);
  const items = r.money('itemRevenue', i.itemRevenue, { absent: 'missing' });
  const shipping = r.money('buyerShipping', i.buyerShipping);
  let tax: Maybe = 0n;
  let remittedBy: 'marketplace' | 'seller' | null = null;
  if (i.tax !== undefined) {
    const t = r.object('tax', i.tax);
    if (t !== null) {
      tax = r.money('tax.amount', t.amount, { absent: 'missing' });
      if (t.remittedBy !== 'marketplace' && t.remittedBy !== 'seller') r.issue('tax.remittedBy', 'out_of_range', 'expected marketplace or seller');
      else remittedBy = t.remittedBy;
    }
  }

  const feeIds = new Set<string>();
  const byCategory = Object.fromEntries(FEE_CATEGORIES.map((category) => [category, 0n as Maybe])) as Record<FeeCategory, Maybe>;
  let charged: Maybe = 0n;
  for (const { item: fee, path } of r.objects('fees', i.fees)) {
    r.id(`${path}.id`, fee.id, feeIds);
    if (!(FEE_CATEGORIES as readonly unknown[]).includes(fee.category)) {
      r.issue(`${path}.category`, 'out_of_range', `expected one of ${FEE_CATEGORIES.join(', ')}`);
      continue;
    }
    const amount = r.money(`${path}.amount`, fee.amount, { signed: true, absent: 'missing' });
    const category = fee.category as FeeCategory;
    byCategory[category] = sum(byCategory[category], amount);
    charged = sum(charged, amount);
  }

  let other: Maybe = 0n;
  const otherIds = new Set<string>();
  for (const { item, path } of r.objects('otherCosts', i.otherCosts)) {
    r.id(`${path}.id`, item.id, otherIds);
    other = sum(other, r.money(`${path}.amount`, item.amount, { signed: true, absent: 'missing' }));
  }

  const basis = r.money('costBasis', i.costBasis, { signed: true, absent: 'missing' });

  let refundedItems: Maybe = 0n;
  let refundedShipping: Maybe = 0n;
  let refundedTax: Maybe = 0n;
  let credited: Maybe = 0n;
  let returnShipping: Maybe = 0n;
  let returned: Maybe = 0n;
  let restocked: Maybe = 0n;
  const refundIds = new Set<string>();
  for (const { item: refund, path: at } of r.objects('refunds', i.refunds)) {
    r.id(`${at}.id`, refund.id, refundIds);
    refundedItems = sum(refundedItems, r.money(`${at}.items`, refund.items));
    refundedShipping = sum(refundedShipping, r.money(`${at}.shipping`, refund.shipping));
    refundedTax = sum(refundedTax, r.money(`${at}.tax`, refund.tax));
    credited = sum(credited, r.money(`${at}.feeCredit`, refund.feeCredit));
    returnShipping = sum(returnShipping, r.money(`${at}.returnShipping`, refund.returnShipping));
    const units = r.quantity(`${at}.unitsReturned`, refund.unitsReturned, 0n, 0n);
    returned = sum(returned, units);
    if (units === 0n) continue;
    const flag = refund.restocked;
    if (flag !== undefined && typeof flag !== 'boolean') r.issue(`${at}.restocked`, 'out_of_range', 'expected true or false');
    else if (flag === undefined) {
      // A known return must say where the units went; an unknown one leaves the restocked count unknown.
      if (units !== null) r.issue(`${at}.restocked`, 'out_of_range', 'say whether returned units go back to stock');
      else restocked = null;
    } else if (flag) restocked = sum(restocked, units);
  }
  if (sold !== null && returned !== null && returned > sold) r.issue('refunds', 'out_of_range', `${returned} units returned of ${sold} sold`);
  if (items !== null && refundedItems !== null && refundedItems > items) {
    warnings.push({ path: 'refunds', code: 'out_of_range', message: 'more item revenue was refunded than was received' });
  }
  if (shipping !== null && refundedShipping !== null && refundedShipping > shipping) {
    warnings.push({ path: 'refunds', code: 'out_of_range', message: 'more shipping was refunded than the buyer paid' });
  }
  if (tax !== null && refundedTax !== null && refundedTax > tax) r.issue('refunds', 'out_of_range', 'more tax refunded than was charged');

  const shippingCost = r.money('shippingCost', i.shippingCost);
  const packaging = r.money('packaging', i.packaging);
  const handling = r.money('handling', i.handling);
  const estimate = i.estimate === undefined ? null : readEstimate(r, i.estimate, s);
  if (r.issues.length > 0) return r.invalid();

  const gross = sum(items, shipping);
  const refunded = sum(refundedItems, refundedShipping);
  const netRevenue = sub(gross, refunded);
  const netFees = sub(charged, credited);
  const netProceeds = sub(netRevenue, netFees);
  const sellingTotal = sum(shippingCost, packaging, handling, returnShipping, other);
  let returnedBasis: Maybe = null;
  if (basis !== null && sold !== null && restocked !== null) {
    returnedBasis = restocked === 0n ? 0n : basis - divide(basis * (sold - restocked), sold, r.rounding);
  }
  const netBasis = sub(basis, returnedBasis);
  const profit = sub(sub(netProceeds, sellingTotal), netBasis);
  if (profit !== null && profit < 0n) warnings.push({ path: 'profit', code: 'negative', message: 'the sale lost money' });

  const ratio = (part: Maybe, whole: Maybe, positiveOnly: boolean): string | null =>
    part === null || whole === null || (positiveOnly && whole <= 0n) ? null : ratioPercent(part, whole, ratioScale, r.rounding);

  let variance: ActualFigures['variance'] = null;
  if (estimate !== null) {
    const v = estimate.scale;
    const up = (value: Maybe): Maybe => (value === null ? null : value * pow10(v - s));
    const est = (value: Decimal | null): Maybe => (value === null ? null : value.units * pow10(v - value.scale));
    variance = {
      scale: v,
      revenue: fmt(sub(up(netRevenue), est(estimate.revenue)), v),
      fees: fmt(sub(up(netFees), est(estimate.fees)), v),
      sellingCosts: fmt(sub(up(sellingTotal), est(estimate.selling)), v),
      costBasis: fmt(sub(up(netBasis), est(estimate.basis)), v),
      profit: fmt(sub(up(profit), est(estimate.profit)), v)
    };
  }

  return {
    status: r.missing.length === 0 ? 'complete' : 'incomplete',
    missing: r.missing,
    warnings,
    currency: r.currencyCode,
    units: {
      sold: sold === null ? null : sold.toString(),
      returned: returned === null ? null : returned.toString(),
      restocked: restocked === null ? null : restocked.toString(),
      notRestocked: sold === null || restocked === null ? null : (sold - restocked).toString()
    },
    revenue: { items: fmt(items, s), shipping: fmt(shipping, s), gross: fmt(gross, s), refunded: fmt(refunded, s), net: fmt(netRevenue, s) },
    tax:
      remittedBy === null
        ? null
        : {
            amount: fmt(tax, s),
            refunded: fmt(refundedTax, s),
            remittedBy,
            sellerPayable: remittedBy === 'seller' ? fmt(sub(tax, refundedTax), s) : format(0n, s)
          },
    fees: {
      charged: fmt(charged, s),
      credited: fmt(credited, s),
      net: fmt(netFees, s),
      byCategory: Object.fromEntries(FEE_CATEGORIES.map((category) => [category, fmt(byCategory[category], s)])) as Record<FeeCategory, string | null>
    },
    netProceeds: fmt(netProceeds, s),
    sellingCosts: {
      shipping: fmt(shippingCost, s),
      packaging: fmt(packaging, s),
      handling: fmt(handling, s),
      returnShipping: fmt(returnShipping, s),
      other: fmt(other, s),
      total: fmt(sellingTotal, s)
    },
    costBasis: { sold: fmt(basis, s), returnedToInventory: fmt(returnedBasis, s), net: fmt(netBasis, s) },
    profit: fmt(profit, s),
    marginPercent: ratio(profit, netRevenue, false),
    roiPercent: ratio(profit, netBasis, true),
    roiOnTotalCostPercent: ratio(profit, sum(netBasis, netFees, sellingTotal), true),
    variance
  };
}
