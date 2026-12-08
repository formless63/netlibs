/**
 * Actual transaction economics: what one completed sale earned after fees,
 * shipping, refunds and returns, and how that differs from its estimate.
 */
import { divide, fmt, format, parseDecimal, ratioPercent, rescaleExact, sub, sum, type Maybe, type RoundingMode } from './decimal.ts';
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
  /** Units the buyer sent back. Defaults to 0 (a partial refund without a return). */
  unitsReturned?: Quantity;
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
  /** Cost basis of all `quantity` units sold, at the currency's precision. */
  costBasis: string | null;
  refunds?: readonly Refund[];
  /** The estimate made before the sale, for variance. Must be in the same currency. */
  estimate?: SaleEstimate;
  /** Decimal places of percentages. Defaults to 2. */
  ratioScale?: number;
}

export interface ActualFigures {
  currency: string;
  units: { sold: string | null; returned: string; restocked: string; kept: string | null };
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
  /** `revenue.net − fees.net`. */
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
  marginPercent: string | null;
  roiPercent: string | null;
  /**
   * Actual minus estimate: `revenue` compares `revenue.net` with the
   * estimate's gross revenue, `costBasis` the net basis. Null without an estimate.
   */
  variance: { revenue: string | null; fees: string | null; sellingCosts: string | null; costBasis: string | null; profit: string | null } | null;
}

export type ActualSaleResult = ({ status: 'complete' | 'incomplete'; missing: string[]; warnings: Issue[] } & ActualFigures) | InvalidResult;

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
  r.context(input.currency, input.rounding);
  const s = r.scale;
  const ratioScale = input.ratioScale ?? 2;
  if (!Number.isInteger(ratioScale) || ratioScale < 0 || ratioScale > 12) r.issue('ratioScale', 'out_of_range', 'expected an integer from 0 to 12');
  const warnings: Issue[] = [];

  const sold = r.quantity('quantity', input.quantity, 1n);
  const items = r.money('itemRevenue', input.itemRevenue, { absent: 'missing' });
  const shipping = r.money('buyerShipping', input.buyerShipping);
  let tax: Maybe = 0n;
  let remittedBy: 'marketplace' | 'seller' | null = null;
  if (input.tax !== undefined) {
    tax = r.money('tax.amount', input.tax.amount, { absent: 'missing' });
    if (input.tax.remittedBy !== 'marketplace' && input.tax.remittedBy !== 'seller') r.issue('tax.remittedBy', 'out_of_range', 'expected marketplace or seller');
    else remittedBy = input.tax.remittedBy;
  }

  const feeIds = new Set<string>();
  const byCategory = Object.fromEntries(FEE_CATEGORIES.map((category) => [category, 0n as Maybe])) as Record<FeeCategory, Maybe>;
  let charged: Maybe = 0n;
  (input.fees ?? []).forEach((fee, index) => {
    r.id(`fees[${index}].id`, fee.id, feeIds);
    if (!(FEE_CATEGORIES as readonly string[]).includes(fee.category)) {
      r.issue(`fees[${index}].category`, 'out_of_range', `expected one of ${FEE_CATEGORIES.join(', ')}`);
      return;
    }
    const amount = r.money(`fees[${index}].amount`, fee.amount, { signed: true, absent: 'missing' });
    byCategory[fee.category] = sum(byCategory[fee.category], amount);
    charged = sum(charged, amount);
  });

  let other: Maybe = 0n;
  const otherIds = new Set<string>();
  (input.otherCosts ?? []).forEach((item, index) => {
    r.id(`otherCosts[${index}].id`, item.id, otherIds);
    other = sum(other, r.money(`otherCosts[${index}].amount`, item.amount, { signed: true, absent: 'missing' }));
  });

  const basis = r.money('costBasis', input.costBasis, { signed: true, absent: 'missing' });

  let refundedItems: Maybe = 0n;
  let refundedShipping: Maybe = 0n;
  let refundedTax: Maybe = 0n;
  let credited: Maybe = 0n;
  let returnShipping: Maybe = 0n;
  let returned = 0n;
  let restocked = 0n;
  const refundIds = new Set<string>();
  (input.refunds ?? []).forEach((refund, index) => {
    const at = `refunds[${index}]`;
    r.id(`${at}.id`, refund.id, refundIds);
    refundedItems = sum(refundedItems, r.money(`${at}.items`, refund.items));
    refundedShipping = sum(refundedShipping, r.money(`${at}.shipping`, refund.shipping));
    refundedTax = sum(refundedTax, r.money(`${at}.tax`, refund.tax));
    credited = sum(credited, r.money(`${at}.feeCredit`, refund.feeCredit));
    returnShipping = sum(returnShipping, r.money(`${at}.returnShipping`, refund.returnShipping));
    const units = r.quantity(`${at}.unitsReturned`, refund.unitsReturned, 0n, 0n) ?? 0n;
    returned += units;
    if (units > 0n) {
      if (typeof refund.restocked !== 'boolean') r.issue(`${at}.restocked`, 'out_of_range', 'say whether returned units go back to stock');
      else if (refund.restocked) restocked += units;
    }
  });
  if (sold !== null && returned > sold) r.issue('refunds', 'out_of_range', `${returned} units returned of ${sold} sold`);
  if (items !== null && refundedItems !== null && refundedItems > items) {
    warnings.push({ path: 'refunds', code: 'out_of_range', message: 'more item revenue was refunded than was received' });
  }
  if (shipping !== null && refundedShipping !== null && refundedShipping > shipping) {
    warnings.push({ path: 'refunds', code: 'out_of_range', message: 'more shipping was refunded than the buyer paid' });
  }
  if (tax !== null && refundedTax !== null && refundedTax > tax) r.issue('refunds', 'out_of_range', 'more tax refunded than was charged');

  const shippingCost = r.money('shippingCost', input.shippingCost);
  const packaging = r.money('packaging', input.packaging);
  const handling = r.money('handling', input.handling);

  // Estimate for variance, read before any figure is formatted.
  let estimate: { revenue: Maybe; fees: Maybe; selling: Maybe; basis: Maybe; profit: Maybe } | null = null;
  if (input.estimate !== undefined) {
    const e = input.estimate;
    if (e.status === 'invalid') r.issue('estimate', 'out_of_range', 'the estimate is invalid');
    else if (e.currency !== r.currencyCode) r.issue('estimate.currency', 'currency_mismatch', `estimate is in ${e.currency}, sale in ${r.currencyCode}`);
    else {
      const read = (path: string, value: string | null): Maybe => {
        if (value === null) return null;
        const parsed = parseDecimal(value);
        const units = parsed === null ? null : rescaleExact(parsed, s);
        return units ?? r.issue(`estimate.${path}`, 'currency_mismatch', 'the estimate uses a different exponent');
      };
      estimate = {
        revenue: read('revenue.gross', e.revenue.gross),
        fees: read('fees.total', e.fees.total),
        selling: read('sellingCosts.total', e.sellingCosts.total),
        basis: read('costBasis', e.costBasis),
        profit: read('profit', e.profit)
      };
    }
  }
  if (r.issues.length > 0) return r.invalid();

  const gross = sum(items, shipping);
  const refunded = sum(refundedItems, refundedShipping);
  const netRevenue = sub(gross, refunded);
  const netFees = sub(charged, credited);
  const netProceeds = sub(netRevenue, netFees);
  const sellingTotal = sum(shippingCost, packaging, handling, returnShipping, other);
  let returnedBasis: Maybe = null;
  if (basis !== null && sold !== null) {
    returnedBasis = restocked === 0n ? 0n : basis - divide(basis * (sold - restocked), sold, r.rounding);
  }
  const netBasis = sub(basis, returnedBasis);
  const profit = sub(sub(netProceeds, sellingTotal), netBasis);
  if (profit !== null && profit < 0n) warnings.push({ path: 'profit', code: 'negative', message: 'the sale lost money' });

  const ratio = (part: Maybe, whole: Maybe, positiveOnly: boolean): string | null =>
    part === null || whole === null || (positiveOnly && whole <= 0n) ? null : ratioPercent(part, whole, ratioScale, r.rounding);

  return {
    status: r.missing.length === 0 ? 'complete' : 'incomplete',
    missing: r.missing,
    warnings,
    currency: r.currencyCode,
    units: {
      sold: sold === null ? null : sold.toString(),
      returned: returned.toString(),
      restocked: restocked.toString(),
      kept: sold === null ? null : (sold - restocked).toString()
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
    variance:
      estimate === null
        ? null
        : {
            revenue: fmt(sub(netRevenue, estimate.revenue), s),
            fees: fmt(sub(netFees, estimate.fees), s),
            sellingCosts: fmt(sub(sellingTotal, estimate.selling), s),
            costBasis: fmt(sub(netBasis, estimate.basis), s),
            profit: fmt(sub(profit, estimate.profit), s)
          }
  };
}
