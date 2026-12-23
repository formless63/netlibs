import { EbayError, invalidInput, invalidResponse } from './errors.ts';
import { sumAmounts, xmlMoney, type EbayAmount, type EbayMoney } from './money.ts';
import { childElement, childElements, parseXml, XmlParseError, type XmlElement } from '@formless63/provider-http/xml';

/** The Trading API schema version this client speaks. */
export const EBAY_TRADING_COMPATIBILITY_LEVEL = '1489';
export const EBAY_TRADING_PATH = '/ws/api.dll';
/** The Trading calls this client makes. All are reads, so repeating one after a token refresh is safe. */
export const EBAY_TRADING_READ_CALLS: ReadonlySet<string> = new Set(['GetMyeBayBuying']);

/**
 * Trading `SiteID` per REST marketplace id. A Trading call on a marketplace not listed here is refused
 * rather than answered with another site's data.
 */
export const EBAY_TRADING_SITE_IDS: Readonly<Record<string, number>> = {
  EBAY_US: 0,
  EBAY_CA: 2,
  EBAY_GB: 3,
  EBAY_AU: 15,
  EBAY_AT: 16,
  EBAY_BE: 23,
  EBAY_FR: 71,
  EBAY_DE: 77,
  EBAY_IT: 101,
  EBAY_NL: 146,
  EBAY_ES: 186,
  EBAY_CH: 193,
  EBAY_HK: 201,
  EBAY_IN: 203,
  EBAY_IE: 205,
  EBAY_MY: 207,
  EBAY_PH: 211,
  EBAY_PL: 212,
  EBAY_SG: 216
};

/** Trading error codes that mean the user token is missing, invalid or expired. */
const AUTH_ERROR_CODES = new Set(['930', '931', '932', '16110', '21916984', '21917053']);
/** Trading error codes that mean a call limit was reached. */
const RATE_ERROR_CODES = new Set(['518', '21919144']);

export const EBAY_WATCHLIST_MAX_PER_PAGE = 200;
export const EBAY_WON_LIST_MAX_DAYS = 60;

type XmlValue = string | number | boolean | XmlFields;
interface XmlFields {
  [name: string]: XmlValue;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function serialize(fields: XmlFields): string {
  return Object.entries(fields)
    .map(([name, value]) => {
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw invalidInput('an eBay Trading field name is malformed');
      const inner = typeof value === 'object' ? serialize(value) : escapeXml(String(value));
      return `<${name}>${inner}</${name}>`;
    })
    .join('');
}

/** A Trading request document. Authentication travels in the IAF header, never in the body. */
export function tradingRequest(callName: string, fields: XmlFields): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents">${serialize(fields)}</${callName}Request>`
  );
}

export interface TradingFailure {
  codes: string[];
  message: string | null;
}

/**
 * Parses a Trading answer and checks `Ack`. Returns the root element, or a failure to turn into an
 * error. Trading answers HTTP 200 even when a call fails.
 */
export function readTradingResponse(
  text: string,
  callName: string,
  operation: string,
  maxBytes: number
): { root: XmlElement; failure: TradingFailure | null } {
  let root: XmlElement;
  try {
    root = parseXml(text, { maxBytes });
  } catch (error) {
    if (error instanceof XmlParseError) throw invalidResponse(operation, `the eBay answer to ${operation} is not XML`, 200);
    throw error;
  }
  if (root.name !== `${callName}Response`) {
    throw invalidResponse(operation, `the eBay answer to ${operation} has an unexpected shape`, 200);
  }
  const ack = childElement(root, 'Ack')?.text.trim() ?? '';
  if (ack === 'Success' || ack === 'Warning') return { root, failure: null };
  if (ack !== 'Failure' && ack !== 'PartialFailure') {
    throw invalidResponse(operation, `the eBay answer to ${operation} has no acknowledgement`, 200);
  }
  const errors = childElements(root, 'Errors').filter((error) => childElement(error, 'SeverityCode')?.text.trim() !== 'Warning');
  return {
    root,
    failure: {
      codes: errors.map((error) => childElement(error, 'ErrorCode')?.text.trim() ?? '').filter((code) => /^\d{1,12}$/.test(code)),
      message: childElement(errors[0], 'ShortMessage')?.text.trim() || null
    }
  };
}

export function tradingFailureError(
  failure: TradingFailure,
  operation: string,
  safeText: (text: string) => string
): EbayError {
  const auth = failure.codes.some((code) => AUTH_ERROR_CODES.has(code));
  const rate = failure.codes.some((code) => RATE_ERROR_CODES.has(code));
  return new EbayError({
    kind: auth ? 'unauthorized' : rate ? 'rate_limited' : 'invalid_request',
    message: `eBay refused ${operation}${failure.message ? `: ${safeText(failure.message)}` : ''}`,
    status: 200,
    operation,
    providerCode: failure.codes[0] ?? null
  });
}

export function isTradingAuthFailure(failure: TradingFailure): boolean {
  return failure.codes.some((code) => AUTH_ERROR_CODES.has(code));
}

/* ------------------------------------------------------------------ shared readers */

const textOf = (element: XmlElement | null): string | null => {
  const value = element?.text.trim();
  return value ? value : null;
};
const path = (element: XmlElement | null, ...names: string[]): XmlElement | null =>
  names.reduce<XmlElement | null>((current, name) => childElement(current, name), element);

function iso(element: XmlElement | null): string | null {
  const value = textOf(element);
  if (value === null) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function integer(element: XmlElement | null): number | null | undefined {
  const value = textOf(element);
  if (value === null) return null;
  return /^\d{1,9}$/.test(value) ? Number(value) : undefined;
}

/** Money that must be well-formed when present: a malformed amount refuses the row. */
class Malformed extends Error {}
function requireMoney(element: XmlElement | null): EbayMoney | null {
  const value = xmlMoney(element);
  if (value === undefined) throw new Malformed();
  return value;
}

export interface TradingPage {
  pageNumber: number;
  totalPages: number | null;
  totalEntries: number | null;
}

function pagination(container: XmlElement | null, pageNumber: number): TradingPage {
  const result = childElement(container, 'PaginationResult');
  const totalPages = integer(childElement(result, 'TotalNumberOfPages'));
  const totalEntries = integer(childElement(result, 'TotalNumberOfEntries'));
  return { pageNumber, totalPages: totalPages ?? null, totalEntries: totalEntries ?? null };
}

/* ------------------------------------------------------------------ watch list */

/** One item on the user's watch list. Prices are the listing's current asking price or bid. */
export interface EbayWatchlistItem {
  /** The legacy numeric item id (Trading id space). */
  legacyItemId: string;
  title: string | null;
  itemUrl: string | null;
  endsAt: string | null;
  sellerUserId: string | null;
  /** `SellingStatus.CurrentPrice`: the current price or highest bid. */
  currentPrice: EbayMoney | null;
  /** `ListingType`, e.g. `FixedPriceItem` or `Chinese` (auction). */
  listingType: string | null;
}

export function watchlistRequest(pageNumber: number, entriesPerPage: number): string {
  return tradingRequest('GetMyeBayBuying', {
    DetailLevel: 'ReturnAll',
    WatchList: { Include: true, Pagination: { EntriesPerPage: entriesPerPage, PageNumber: pageNumber } }
  });
}

export function mapWatchlist(
  root: XmlElement,
  pageNumber: number,
  skipped: (index: number) => void
): { items: EbayWatchlistItem[]; page: TradingPage; rows: number } {
  const container = childElement(root, 'WatchList');
  const items: EbayWatchlistItem[] = [];
  const rows = childElements(childElement(container, 'ItemArray'), 'Item');
  rows.forEach((item, index) => {
    const legacyItemId = textOf(childElement(item, 'ItemID'));
    try {
      if (legacyItemId === null || !/^\d{1,20}$/.test(legacyItemId)) throw new Malformed();
      items.push({
        legacyItemId,
        title: textOf(childElement(item, 'Title')),
        itemUrl: textOf(path(item, 'ListingDetails', 'ViewItemURL')),
        endsAt: iso(path(item, 'ListingDetails', 'EndTime')),
        sellerUserId: textOf(path(item, 'Seller', 'UserID')),
        currentPrice: requireMoney(path(item, 'SellingStatus', 'CurrentPrice')),
        listingType: textOf(childElement(item, 'ListingType'))
      });
    } catch (error) {
      if (!(error instanceof Malformed)) throw error;
      skipped(index);
    }
  });
  return { items, page: pagination(container, pageNumber), rows: rows.length };
}

/* ------------------------------------------------------------------ won list (purchases) */

/** One purchased line from the won list. Amounts are completed-transaction prices. */
export interface EbayPurchaseLine {
  /**
   * The line's identity: `OrderLineItemID`, else `<ItemID>-<TransactionID>`. `TransactionID` alone is
   * not unique: eBay gives every auction win `TransactionID` 0.
   */
  lineKey: string;
  transactionId: string;
  orderLineItemId: string | null;
  legacyItemId: string | null;
  title: string | null;
  sku: string | null;
  quantity: number | null;
  /** `TransactionPrice`: the price of one unit, not the line (multiply by `quantity`). */
  transactionPrice: EbayMoney | null;
  /** `TotalTransactionPrice`. */
  totalTransactionPrice: EbayMoney | null;
  /** `TotalPrice`. */
  totalPrice: EbayMoney | null;
  /** `ShippingServiceSelected.ShippingServiceCost` of this transaction: the service the buyer chose. */
  shippingCost: EbayMoney | null;
  /** `ShippingDetails.SalesTax.SalesTaxAmount`. */
  salesTax: EbayMoney | null;
  purchasedAt: string | null;
  paidAt: string | null;
  sellerUserId: string | null;
  itemUrl: string | null;
}

/** One checkout: lines sharing an eBay `OrderID`, or a single line bought on its own. */
export interface EbayPurchase {
  /** `OrderID`, or `line:<lineKey>` for a line bought on its own. Stable across calls. */
  key: string;
  orderId: string | null;
  sellerUserId: string | null;
  createdAt: string | null;
  /** `Order.Total` as eBay reported it; null for a single-line purchase. */
  orderTotal: EbayMoney | null;
  /** `Order.Subtotal`. */
  orderSubtotal: EbayMoney | null;
  /** Derived: the exact sum of the lines' `totalTransactionPrice`, when every line has one and they share a currency. */
  linesTotal: EbayAmount | null;
  /**
   * The order's `ShippingServiceSelected.ShippingServiceCost`, else the single line's. Null for a
   * multi-line checkout without an order figure: per-line costs are not added, since combined shipping
   * can make the order's charge smaller than their sum.
   */
  shippingCost: EbayAmount | null;
  /** Derived: the exact sum of the lines' `salesTax`, when every line has one and they share a currency. */
  salesTax: EbayAmount | null;
  lines: EbayPurchaseLine[];
}

export function wonListRequest(pageNumber: number, entriesPerPage: number, durationInDays: number | null): string {
  return tradingRequest('GetMyeBayBuying', {
    DetailLevel: 'ReturnAll',
    WonList: {
      Include: true,
      ...(durationInDays === null ? {} : { DurationInDays: durationInDays }),
      Pagination: { EntriesPerPage: entriesPerPage, PageNumber: pageNumber }
    }
  });
}

function mapPurchaseLine(transaction: XmlElement): EbayPurchaseLine {
  const transactionId = textOf(childElement(transaction, 'TransactionID'));
  if (transactionId === null || !/^[\w-]{1,40}$/.test(transactionId)) throw new Malformed();
  const item = childElement(transaction, 'Item');
  const quantity = integer(childElement(transaction, 'QuantityPurchased'));
  if (quantity === undefined) throw new Malformed();
  const orderLineItemId = textOf(childElement(transaction, 'OrderLineItemID'));
  const legacyItemId = textOf(childElement(item, 'ItemID'));
  // Without either, two auction wins (both TransactionID 0) could not be told apart.
  if (orderLineItemId === null && legacyItemId === null) throw new Malformed();
  return {
    lineKey: orderLineItemId ?? `${legacyItemId}-${transactionId}`,
    transactionId,
    orderLineItemId,
    legacyItemId,
    title: textOf(childElement(item, 'Title')),
    sku: textOf(childElement(item, 'SKU')),
    quantity,
    transactionPrice: requireMoney(childElement(transaction, 'TransactionPrice')),
    totalTransactionPrice: requireMoney(childElement(transaction, 'TotalTransactionPrice')),
    totalPrice: requireMoney(childElement(transaction, 'TotalPrice')),
    shippingCost: requireMoney(path(transaction, 'ShippingServiceSelected', 'ShippingServiceCost')),
    salesTax: requireMoney(path(transaction, 'ShippingDetails', 'SalesTax', 'SalesTaxAmount')),
    purchasedAt: iso(childElement(transaction, 'CreatedDate')),
    paidAt: iso(childElement(transaction, 'PaidTime')),
    sellerUserId: textOf(path(item, 'Seller', 'UserID')) ?? textOf(path(transaction, 'Seller', 'UserID')),
    itemUrl: textOf(path(item, 'ListingDetails', 'ViewItemURL'))
  };
}

interface WonEntry {
  order: XmlElement | null;
  transactions: XmlElement[];
}

/**
 * The won list's entries. eBay documents an `OrderTransaction` as holding either one `Transaction`, or
 * an `Order` whose `TransactionArray` holds the lines of a combined checkout; both are read.
 */
export function mapWonListPage(root: XmlElement, pageNumber: number): { entries: WonEntry[]; page: TradingPage } {
  const container = childElement(root, 'WonList');
  const entries = childElements(childElement(container, 'OrderTransactionArray'), 'OrderTransaction').map((entry) => {
    const order = childElement(entry, 'Order');
    const transactions = [
      ...childElements(entry, 'Transaction'),
      ...childElements(childElement(order, 'TransactionArray'), 'Transaction')
    ];
    return { order, transactions };
  });
  return { entries, page: pagination(container, pageNumber) };
}

/**
 * Groups won-list entries into purchases, in first-seen order. A line seen twice (same `lineKey`: eBay
 * can repeat one across pages while the list changes) is kept once; distinct lines are never merged.
 * Throws `invalid_response` on a malformed line: silently dropping a purchase would lose it.
 */
export function groupPurchases(entries: readonly WonEntry[], operation: string): EbayPurchase[] {
  const groups = new Map<string, { order: XmlElement | null; lines: EbayPurchaseLine[] }>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const orderId = textOf(childElement(entry.order, 'OrderID'));
    for (const transaction of entry.transactions) {
      let line: EbayPurchaseLine;
      try {
        line = mapPurchaseLine(transaction);
      } catch (error) {
        if (error instanceof Malformed) throw invalidResponse(operation, `the eBay answer to ${operation} has a malformed purchase`, 200);
        throw error;
      }
      if (seen.has(line.lineKey)) continue;
      seen.add(line.lineKey);
      const key = orderId ?? `line:${line.lineKey}`;
      const group = groups.get(key) ?? { order: entry.order, lines: [] };
      group.order ??= entry.order;
      group.lines.push(line);
      groups.set(key, group);
    }
  }
  return [...groups].map(([key, { order, lines }]) => {
    let orderTotal: EbayMoney | null;
    let orderSubtotal: EbayMoney | null;
    let orderShipping: EbayMoney | null;
    try {
      orderTotal = requireMoney(childElement(order, 'Total'));
      orderSubtotal = requireMoney(childElement(order, 'Subtotal'));
      orderShipping = requireMoney(path(order, 'ShippingServiceSelected', 'ShippingServiceCost'));
    } catch (error) {
      if (error instanceof Malformed) throw invalidResponse(operation, `the eBay answer to ${operation} has a malformed purchase`, 200);
      throw error;
    }
    const totals = lines.map((line) => line.totalTransactionPrice);
    const linesTotal = totals.every((total) => total !== null)
      ? sumAmounts(totals.map((total) => ({ value: total.value, currency: total.currency })))
      : null;
    const single = lines.length === 1 ? lines[0] : undefined;
    const shipping = orderShipping ?? single?.shippingCost ?? null;
    const taxes = lines.map((line) => line.salesTax);
    const salesTax = taxes.every((tax) => tax !== null)
      ? sumAmounts(taxes.map((tax) => ({ value: tax.value, currency: tax.currency })))
      : null;
    const dates = lines.map((line) => line.purchasedAt).filter((value) => value !== null).sort();
    return {
      key,
      orderId: key.startsWith('line:') ? null : key,
      sellerUserId: lines.find((line) => line.sellerUserId !== null)?.sellerUserId ?? null,
      createdAt: iso(childElement(order, 'CreatedTime')) ?? dates[0] ?? null,
      orderTotal,
      orderSubtotal,
      linesTotal,
      shippingCost: shipping ? { value: shipping.value, currency: shipping.currency } : null,
      salesTax,
      lines
    };
  });
}
