import { z } from 'zod';

import { invalidInput } from './errors.ts';
import { amountSchema, divideAmount, money, sumAmounts, zeroLike, type EbayAmount, type EbayMoney } from './money.ts';

/** `orderPaymentStatus` values eBay documents. */
export const EBAY_PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED', 'PARTIALLY_REFUNDED', 'FULLY_REFUNDED'] as const;
export type EbayPaymentStatus = (typeof EBAY_PAYMENT_STATUSES)[number];
/** `orderFulfillmentStatus` and `lineItemFulfillmentStatus` values. */
export const EBAY_FULFILLMENT_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'FULFILLED'] as const;
export type EbayFulfillmentStatus = (typeof EBAY_FULFILLMENT_STATUSES)[number];
/** `cancelStatus.cancelState` values. */
export const EBAY_CANCEL_STATES = ['NONE_REQUESTED', 'IN_PROGRESS', 'CANCELED'] as const;
export type EbayCancelState = (typeof EBAY_CANCEL_STATES)[number];
/** `refundStatus` values. */
export const EBAY_REFUND_STATUSES = ['PENDING', 'REFUNDED', 'FAILED'] as const;
export type EbayRefundStatus = (typeof EBAY_REFUND_STATUSES)[number];

/** A status: one eBay documents, `unrecognized` for anything else (the raw text is kept), or null. */
export type Status<T extends string> = T | 'unrecognized' | null;

export const EBAY_ORDERS_DEFAULT_LIMIT = 50;
export const EBAY_ORDERS_MAX_LIMIT = 200;
/** Most order ids one `getOrders` call takes. */
export const EBAY_ORDERS_MAX_IDS = 50;

/**
 * A completed sale on the seller's account. Every amount is one eBay reported, except those marked
 * derived, which are exact sums or quotients of reported amounts in one currency.
 */
export interface EbayOrder {
  /**
   * With `keepRaw` only: this order's object as eBay sent it (for `getOrder`, the whole answer). Not
   * validated. It holds the buyer's personal data (name, address, email, phone, tax id) that the
   * normalized fields leave out.
   */
  raw?: unknown;
  orderId: string;
  legacyOrderId: string | null;
  /** The seller's sales record number. */
  salesRecordReference: string | null;
  sellerId: string | null;
  /** The buyer's eBay user name: a handle, not a person's name. */
  buyerUsername: string | null;
  /** The first line's `listingMarketplaceId`. */
  marketplaceId: string | null;
  createdAt: string;
  /** The incremental-sync watermark (`lastModifiedDate`). */
  lastModifiedAt: string | null;
  paymentStatus: Status<EbayPaymentStatus>;
  fulfillmentStatus: Status<EbayFulfillmentStatus>;
  cancelState: Status<EbayCancelState>;
  /** eBay's own status strings, verbatim. */
  providerStatus: { payment: string | null; fulfillment: string | null; cancel: string | null };
  cancelledAt: string | null;
  /** The latest payment date among payments eBay reports as `PAID`. */
  paidAt: string | null;
  amounts: {
    /** What the buyer paid in total. */
    total: EbayMoney | null;
    /**
     * Item prices before discounts. When eBay omits it, the exact sum of the lines' `lineItemCost`
     * (then `convertedFrom` is null and `priceSubtotalSource` is `'lines'`).
     */
    priceSubtotal: EbayMoney | null;
    /** Where `priceSubtotal` came from: eBay's pricing summary, the line costs, or neither. */
    priceSubtotalSource: 'ebay' | 'lines' | null;
    /** Negative, as eBay reports it. */
    priceDiscount: EbayMoney | null;
    deliveryCost: EbayMoney | null;
    /** Negative, as eBay reports it. */
    deliveryDiscount: EbayMoney | null;
    tax: EbayMoney | null;
    /** Special fees the buyer paid (recycling fees and the like). eBay only sends it with the `TAX_BREAKDOWN` field group. */
    buyerFee: EbayMoney | null;
    adjustment: EbayMoney | null;
    /** Fees eBay deducted from the seller's payout for this order: one aggregate, not itemized. */
    marketplaceFee: EbayMoney | null;
    /** The amount final value fees were calculated on; not a fee. */
    feeBasis: EbayMoney | null;
    totalDueSeller: EbayMoney | null;
    /**
     * Derived: the sum of refunds eBay reports as `REFUNDED`; zero in the order's currency when there are
     * none. Null when it cannot be known: a refund with a missing or unrecognized status, a completed
     * refund without an amount, or refunds in mixed currencies.
     */
    refunded: EbayAmount | null;
  };
  lines: EbayOrderLine[];
  refunds: EbayRefund[];
  /** The first ship-to address's country and region only. The rest is personal data and not copied. */
  shipTo: { countryCode: string | null; stateOrProvince: string | null } | null;
}

export interface EbayOrderLine {
  lineItemId: string;
  legacyItemId: string | null;
  legacyVariationId: string | null;
  sku: string | null;
  title: string | null;
  quantity: number;
  /** The line price before discounts (all units). */
  lineItemCost: EbayMoney | null;
  discountedLineItemCost: EbayMoney | null;
  /** The buyer's total for the line. */
  total: EbayMoney | null;
  /** Derived: `lineItemCost / quantity`, exact, or null when it does not terminate. eBay reports no unit price. */
  unitPrice: EbayAmount | null;
  shippingCost: EbayMoney | null;
  /** Derived: the sum of `taxes[]`; zero in the line's currency when eBay sends an empty list; null when absent. */
  tax: EbayAmount | null;
  /**
   * Derived: the sum of `ebayCollectAndRemitTaxes[]`: tax eBay collected and remits itself. Kept apart
   * from `tax`. Zero for an empty list, null when absent.
   */
  collectAndRemitTax: EbayAmount | null;
  refunds: Array<{ refundId: string | null; amount: EbayMoney | null; refundedAt: string | null }>;
  fulfillmentStatus: Status<EbayFulfillmentStatus>;
  marketplaceId: string | null;
  soldFormat: string | null;
}

export interface EbayRefund {
  refundId: string | null;
  refundReferenceId: string | null;
  status: Status<EbayRefundStatus>;
  statusRaw: string | null;
  /** The seller's net refund. eBay excludes tax it collected, so the buyer may get more. */
  amount: EbayMoney | null;
  refundedAt: string | null;
}

export interface EbayShippingFulfillment {
  fulfillmentId: string;
  carrierCode: string | null;
  trackingNumber: string | null;
  shippedAt: string | null;
  lines: Array<{ lineItemId: string; quantity: number | null }>;
  /** With `keepRaw` only: this fulfillment's object as eBay sent it. Not validated. */
  raw?: unknown;
}

export interface EbayOrdersQuery {
  /** Orders modified at or after this instant (`lastmodifieddate`, inclusive). The sync watermark. */
  modifiedSince?: Date | string;
  /** Orders modified before this instant. */
  modifiedUntil?: Date | string;
  /** Orders created at or after this instant. eBay ignores `modified*` when this is set. */
  createdSince?: Date | string;
  createdUntil?: Date | string;
  /** eBay accepts only these two pairs. */
  fulfillment?: 'NOT_STARTED|IN_PROGRESS' | 'FULFILLED|IN_PROGRESS';
  /** Page size, 1 to 200. Default 50. */
  limit?: number;
  /** Zero-based. */
  offset?: number;
  /** Also return `TAX_BREAKDOWN` fields (`buyerFee`, collect-and-remit detail). */
  taxBreakdown?: boolean;
}

function instant(value: Date | string, field: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw invalidInput(`eBay order filter ${field} is not a valid instant`, { field });
  return date.toISOString();
}

/** Builds `getOrders` query parameters. Exported so a caller can see exactly what is sent. */
export function ordersQuery(input: EbayOrdersQuery = {}): Record<string, string> {
  const clauses: string[] = [];
  const range = (field: string, from: Date | string | undefined, to: Date | string | undefined, names: [string, string]): void => {
    if (from === undefined && to === undefined) return;
    clauses.push(`${field}:[${from === undefined ? '' : instant(from, names[0])}..${to === undefined ? '' : instant(to, names[1])}]`);
  };
  range('creationdate', input.createdSince, input.createdUntil, ['createdSince', 'createdUntil']);
  range('lastmodifieddate', input.modifiedSince, input.modifiedUntil, ['modifiedSince', 'modifiedUntil']);
  if (input.fulfillment !== undefined) {
    if (input.fulfillment !== 'NOT_STARTED|IN_PROGRESS' && input.fulfillment !== 'FULFILLED|IN_PROGRESS') {
      throw invalidInput('eBay only filters fulfillment by NOT_STARTED|IN_PROGRESS or FULFILLED|IN_PROGRESS');
    }
    clauses.push(`orderfulfillmentstatus:{${input.fulfillment}}`);
  }
  const limit = input.limit ?? EBAY_ORDERS_DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > EBAY_ORDERS_MAX_LIMIT) {
    throw invalidInput(`the eBay orders limit must be an integer from 1 to ${EBAY_ORDERS_MAX_LIMIT}`);
  }
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalidInput('the eBay orders offset must be a non-negative integer');
  return {
    ...(clauses.length > 0 ? { filter: clauses.join(',') } : {}),
    limit: String(limit),
    offset: String(offset),
    ...(input.taxBreakdown ? { fieldGroups: 'TAX_BREAKDOWN' } : {})
  };
}

const ORDER_ID = /^[\w-]{1,64}$/;
export function checkOrderId(orderId: string): string {
  if (typeof orderId !== 'string' || !ORDER_ID.test(orderId)) throw invalidInput('the eBay order id is malformed');
  return orderId;
}

/* ------------------------------------------------------------------ schemas */

const text = z.string();
const id = z.union([z.string(), z.number().int().nonnegative().transform(String)]);
const amount = amountSchema.optional();
const taxSchema = z.object({ taxType: text.optional(), amount });
const lineRefundSchema = z.object({ refundId: id.optional(), amount, refundDate: text.optional() });

const lineSchema = z.object({
  lineItemId: id,
  legacyItemId: id.optional(),
  legacyVariationId: id.optional(),
  sku: text.optional(),
  title: text.optional(),
  quantity: z.number().int().nonnegative(),
  lineItemCost: amount,
  discountedLineItemCost: amount,
  total: amount,
  deliveryCost: z.object({ shippingCost: amount }).optional(),
  taxes: z.array(taxSchema).optional(),
  ebayCollectAndRemitTaxes: z.array(taxSchema).optional(),
  refunds: z.array(lineRefundSchema).optional(),
  lineItemFulfillmentStatus: text.optional(),
  listingMarketplaceId: text.optional(),
  soldFormat: text.optional()
});

export const orderSchema = z.object({
  orderId: id,
  legacyOrderId: id.optional(),
  salesRecordReference: id.optional(),
  sellerId: text.optional(),
  buyer: z.object({ username: text.optional() }).optional(),
  creationDate: text.refine((value) => !Number.isNaN(Date.parse(value))),
  lastModifiedDate: text.optional(),
  orderPaymentStatus: text.optional(),
  orderFulfillmentStatus: text.optional(),
  cancelStatus: z.object({ cancelState: text.optional(), cancelledDate: text.optional() }).optional(),
  pricingSummary: z
    .object({
      total: amount,
      priceSubtotal: amount,
      priceDiscount: amount,
      deliveryCost: amount,
      deliveryDiscount: amount,
      tax: amount,
      fee: amount,
      adjustment: amount
    })
    .optional(),
  totalMarketplaceFee: amount,
  totalFeeBasisAmount: amount,
  paymentSummary: z
    .object({
      totalDueSeller: amount,
      payments: z.array(z.object({ paymentStatus: text.optional(), paymentDate: text.optional() })).optional(),
      refunds: z
        .array(
          z.object({
            refundId: id.optional(),
            refundReferenceId: id.optional(),
            refundStatus: text.optional(),
            refundDate: text.optional(),
            amount
          })
        )
        .optional()
    })
    .optional(),
  fulfillmentStartInstructions: z
    .array(
      z.object({
        shippingStep: z
          .object({
            shipTo: z
              .object({ contactAddress: z.object({ countryCode: text.optional(), stateOrProvince: text.optional() }).optional() })
              .optional()
          })
          .optional()
      })
    )
    .optional(),
  lineItems: z.array(lineSchema)
});

export const ordersPageSchema = z.object({
  orders: z.array(z.unknown()).optional(),
  total: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative().optional(),
  next: text.optional()
});

export const fulfillmentsSchema = z.object({
  fulfillments: z
    .array(
      z.object({
        fulfillmentId: id,
        shippingCarrierCode: text.optional(),
        shipmentTrackingNumber: text.optional(),
        shippedDate: text.optional(),
        lineItems: z.array(z.object({ lineItemId: id, quantity: z.number().int().nonnegative().optional() })).optional()
      })
    )
    .optional()
});

/* ------------------------------------------------------------------ mapping */

const nonEmpty = (value: string | undefined): string | null => (value === undefined || value.trim() === '' ? null : value);

function iso(value: string | undefined): string | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function status<T extends string>(known: readonly T[], value: string | undefined): Status<T> {
  if (value === undefined || value === '') return null;
  return (known as readonly string[]).includes(value) ? (value as T) : 'unrecognized';
}

function taxTotal(taxes: Array<z.infer<typeof taxSchema>> | undefined, sibling: EbayAmount | null): EbayAmount | null {
  if (taxes === undefined) return null;
  // An empty list is eBay saying "no tax": zero in the line's currency, not unknown.
  if (taxes.length === 0) return sibling ? zeroLike(sibling) : null;
  const amounts = taxes.flatMap((tax) => (tax.amount ? [{ value: tax.amount.value, currency: tax.amount.currency }] : []));
  return amounts.length === taxes.length ? sumAmounts(amounts) : null;
}

function mapLine(raw: z.infer<typeof lineSchema>): EbayOrderLine {
  const lineItemCost = money(raw.lineItemCost);
  return {
    lineItemId: raw.lineItemId,
    legacyItemId: raw.legacyItemId ?? null,
    legacyVariationId: raw.legacyVariationId ?? null,
    sku: nonEmpty(raw.sku),
    title: nonEmpty(raw.title),
    quantity: raw.quantity,
    lineItemCost,
    discountedLineItemCost: money(raw.discountedLineItemCost),
    total: money(raw.total),
    unitPrice: lineItemCost ? divideAmount(lineItemCost, raw.quantity) : null,
    shippingCost: money(raw.deliveryCost?.shippingCost),
    tax: taxTotal(raw.taxes, lineItemCost),
    collectAndRemitTax: taxTotal(raw.ebayCollectAndRemitTaxes, lineItemCost),
    refunds: (raw.refunds ?? []).map((refund) => ({
      refundId: refund.refundId ?? null,
      amount: money(refund.amount),
      refundedAt: iso(refund.refundDate)
    })),
    fulfillmentStatus: status(EBAY_FULFILLMENT_STATUSES, raw.lineItemFulfillmentStatus),
    marketplaceId: nonEmpty(raw.listingMarketplaceId),
    soldFormat: nonEmpty(raw.soldFormat)
  };
}

/** Completed refunds, or null when any refund's outcome is unknown: a guess would misstate money. */
function refundedTotal(refunds: readonly EbayRefund[], total: EbayAmount | null): EbayAmount | null {
  const completed: EbayAmount[] = [];
  for (const refund of refunds) {
    if (refund.status === null || refund.status === 'unrecognized') return null;
    if (refund.status !== 'REFUNDED') continue;
    if (!refund.amount) return null;
    completed.push({ value: refund.amount.value, currency: refund.amount.currency });
  }
  if (completed.length > 0) return sumAmounts(completed, true);
  return total ? zeroLike(total) : null;
}

/** The exact sum of every line's `lineItemCost`; null when any is missing or currencies differ. */
function linesSubtotal(lines: readonly EbayOrderLine[]): EbayMoney | null {
  const costs: EbayAmount[] = [];
  for (const line of lines) {
    if (!line.lineItemCost) return null;
    costs.push({ value: line.lineItemCost.value, currency: line.lineItemCost.currency });
  }
  const sum = sumAmounts(costs);
  return sum ? { ...sum, convertedFrom: null } : null;
}

export function mapOrder(raw: z.infer<typeof orderSchema>): EbayOrder {
  const pricing = raw.pricingSummary ?? {};
  const payment = raw.paymentSummary ?? {};
  const refunds: EbayRefund[] = (payment.refunds ?? []).map((refund) => ({
    refundId: refund.refundId ?? null,
    refundReferenceId: refund.refundReferenceId ?? null,
    status: status(EBAY_REFUND_STATUSES, refund.refundStatus),
    statusRaw: nonEmpty(refund.refundStatus),
    amount: money(refund.amount),
    refundedAt: iso(refund.refundDate)
  }));
  const total = money(pricing.total);
  const refunded = refundedTotal(refunds, total);

  let paidAt: string | null = null;
  for (const entry of payment.payments ?? []) {
    if (entry.paymentStatus !== 'PAID') continue;
    const at = iso(entry.paymentDate);
    if (at !== null && (paidAt === null || at > paidAt)) paidAt = at;
  }
  const address = (raw.fulfillmentStartInstructions ?? [])
    .map((instruction) => instruction.shippingStep?.shipTo?.contactAddress)
    .find((candidate) => candidate !== undefined);
  const lines = raw.lineItems.map(mapLine);
  const marketplaceFee = money(raw.totalMarketplaceFee);
  const reportedSubtotal = money(pricing.priceSubtotal);
  const lineSubtotal = reportedSubtotal ? null : linesSubtotal(lines);

  return {
    orderId: raw.orderId,
    legacyOrderId: raw.legacyOrderId ?? null,
    salesRecordReference: raw.salesRecordReference ?? null,
    sellerId: nonEmpty(raw.sellerId),
    buyerUsername: nonEmpty(raw.buyer?.username),
    marketplaceId: lines.find((line) => line.marketplaceId !== null)?.marketplaceId ?? null,
    createdAt: new Date(Date.parse(raw.creationDate)).toISOString(),
    lastModifiedAt: iso(raw.lastModifiedDate),
    paymentStatus: status(EBAY_PAYMENT_STATUSES, raw.orderPaymentStatus),
    fulfillmentStatus: status(EBAY_FULFILLMENT_STATUSES, raw.orderFulfillmentStatus),
    cancelState: status(EBAY_CANCEL_STATES, raw.cancelStatus?.cancelState),
    providerStatus: {
      payment: nonEmpty(raw.orderPaymentStatus),
      fulfillment: nonEmpty(raw.orderFulfillmentStatus),
      cancel: nonEmpty(raw.cancelStatus?.cancelState)
    },
    cancelledAt: iso(raw.cancelStatus?.cancelledDate),
    paidAt,
    amounts: {
      total,
      priceSubtotal: reportedSubtotal ?? lineSubtotal,
      priceSubtotalSource: reportedSubtotal ? 'ebay' : lineSubtotal ? 'lines' : null,
      priceDiscount: money(pricing.priceDiscount),
      deliveryCost: money(pricing.deliveryCost),
      deliveryDiscount: money(pricing.deliveryDiscount),
      tax: money(pricing.tax),
      buyerFee: money(pricing.fee),
      adjustment: money(pricing.adjustment),
      marketplaceFee,
      feeBasis: money(raw.totalFeeBasisAmount),
      totalDueSeller: money(payment.totalDueSeller),
      refunded
    },
    lines,
    refunds,
    shipTo: address
      ? {
          countryCode: address.countryCode && /^[A-Za-z]{2}$/.test(address.countryCode) ? address.countryCode.toUpperCase() : null,
          stateOrProvince: nonEmpty(address.stateOrProvince)
        }
      : null
  };
}

export function mapFulfillments(body: z.infer<typeof fulfillmentsSchema>): EbayShippingFulfillment[] {
  return (body.fulfillments ?? []).map((raw) => ({
    fulfillmentId: raw.fulfillmentId,
    carrierCode: nonEmpty(raw.shippingCarrierCode),
    trackingNumber: nonEmpty(raw.shipmentTrackingNumber),
    shippedAt: iso(raw.shippedDate),
    lines: (raw.lineItems ?? []).map((line) => ({ lineItemId: line.lineItemId, quantity: line.quantity ?? null }))
  }));
}
