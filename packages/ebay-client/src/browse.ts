import { z } from 'zod';

import { compareDecimals, DECIMAL } from './decimal.ts';
import { invalidInput } from './errors.ts';
import { amountSchema, money, type EbayMoney } from './money.ts';

/** Browse `buyingOptions` values. */
export const EBAY_BUYING_OPTIONS = ['FIXED_PRICE', 'AUCTION', 'BEST_OFFER', 'CLASSIFIED_AD'] as const;
export type EbayBuyingOption = (typeof EBAY_BUYING_OPTIONS)[number];

/** Browse `conditions` filter groups. */
export const EBAY_CONDITION_GROUPS = [
  'NEW',
  'USED',
  'UNSPECIFIED',
  'CERTIFIED_REFURBISHED',
  'EXCELLENT_REFURBISHED',
  'VERY_GOOD_REFURBISHED',
  'GOOD_REFURBISHED',
  'SELLER_REFURBISHED'
] as const;
export type EbayConditionGroup = (typeof EBAY_CONDITION_GROUPS)[number];

/** Browse `sort` values. Omit for eBay's "best match". */
export const EBAY_SEARCH_SORTS = ['newlyListed', 'endingSoonest', 'price', '-price', 'distance'] as const;
export type EbaySearchSort = (typeof EBAY_SEARCH_SORTS)[number];

/** Largest Browse page. */
export const EBAY_SEARCH_MAX_LIMIT = 200;
/** Deepest Browse offset; eBay returns at most 10 000 items for one search. */
export const EBAY_SEARCH_MAX_OFFSET = 9999;
/** Most seller names one `sellers` filter takes. */
export const EBAY_SEARCH_MAX_SELLERS = 250;

/** eBay warning: a filter was invalid and ignored. */
export const EBAY_WARNING_FILTER_IGNORED = 12002;
/** eBay warning: a seller name in the filter is unknown; eBay dropped the whole seller filter. */
export const EBAY_WARNING_UNKNOWN_SELLER = 12003;
/** eBay warning: the sort was invalid and ignored. */
export const EBAY_WARNING_SORT_IGNORED = 12008;

/**
 * A typed subset of eBay's `filter` grammar. Values are checked, never escaped: a value holding one of
 * the grammar's characters (`, : { } [ ] |`) is refused, so stored input cannot add clauses.
 */
export interface EbaySearchFilters {
  /** Inclusive lower bound, decimal string. Needs `priceCurrency`. */
  priceMin?: string;
  /** Inclusive upper bound, decimal string. Needs `priceCurrency`. */
  priceMax?: string;
  /** ISO 4217; eBay ignores a price bound without it. */
  priceCurrency?: string;
  buyingOptions?: readonly EbayBuyingOption[];
  conditions?: readonly EbayConditionGroup[];
  /** Numeric condition ids such as `1000` (new) or `3000` (used). */
  conditionIds?: readonly string[];
  /** Seller user names. Narrows a search; it does not anchor one. */
  sellers?: readonly string[];
  /** Only listings created at or after this instant (`itemStartDate`). */
  listedAfter?: Date | string;
}

export interface EbaySearchInput {
  /** Keywords. A search needs `query` or `categoryId`: eBay refuses a filter-only search (12001). */
  query?: string;
  categoryId?: string;
  filters?: EbaySearchFilters;
  sort?: EbaySearchSort;
  /** Page size, 1 to 200. eBay's default is 50. */
  limit?: number;
  /** Opaque token from a previous page's `nextPageToken`. */
  pageToken?: string | null;
}

/** A non-fatal complaint eBay returned with a 200. 12002 and 12008 mean part of the request was ignored. */
export interface EbaySearchWarning {
  errorId: number | null;
  message: string | null;
}

export interface EbaySeller {
  /** User name. eBay is replacing user names of US users with `userId` for some applications. */
  username: string | null;
  /** Immutable user id, when eBay sends one. */
  userId: string | null;
  feedbackScore: number | null;
  /** Decimal string such as `99.7`, as eBay reported it. */
  feedbackPercentage: string | null;
}

/**
 * One listing from a Browse search. Every price here is an **asking price** of a live listing (or the
 * current bid of an auction), never a sale price: Browse does not report completed sales.
 */
export interface EbayListingSummary {
  /** RESTful item id (`v1|…|0`). Not interchangeable with `legacyItemId`. */
  itemId: string;
  /** The numeric id in View Item URLs and the Trading API. */
  legacyItemId: string | null;
  marketplaceId: string | null;
  title: string | null;
  /** The listing's price: the buy-it-now price, or for an auction its current price. */
  askingPrice: EbayMoney | null;
  /** An auction's current highest bid. */
  currentBidPrice: EbayMoney | null;
  /** The first shipping option's cost. */
  shippingCost: EbayMoney | null;
  buyingOptions: string[];
  itemUrl: string | null;
  seller: EbaySeller | null;
  /** Label such as `New`. */
  condition: string | null;
  /** Stable code such as `1000`. */
  conditionId: string | null;
  /** The leaf category, else the first category. */
  categoryId: string | null;
  /** `itemCreationDate`, ISO 8601. */
  listedAt: string | null;
  /** `itemEndDate`, ISO 8601. */
  endsAt: string | null;
  /** With `keepRaw` only: this listing's object as eBay sent it (for `getItem`, the whole answer). Not validated. */
  raw?: unknown;
}

export interface EbaySearchPage {
  listings: EbayListingSummary[];
  /** eBay's match count; eBay says not to page by it. */
  total: number | null;
  /** The offset of this page. */
  offset: number | null;
  limit: number | null;
  /** Pass back as `pageToken` for the next page; null on the last page or at the end of eBay's window. */
  nextPageToken: string | null;
  /** True when eBay has more results but its 10 000-item window ends here: narrow the search to see them. */
  windowExhausted: boolean;
  /** Rows eBay returned, readable or not. */
  rows: number;
  warnings: EbaySearchWarning[];
  /** With `keepRaw` only: the whole answer body as eBay sent it. Not validated. */
  raw?: unknown;
}

/** One listing from Browse `getItem`: a summary plus availability. Prices are asking prices. */
export interface EbayItem extends EbayListingSummary {
  /** `estimatedAvailabilities[0].estimatedAvailableQuantity`. */
  availableQuantity: number | null;
  /** `estimatedAvailabilities[0].estimatedSoldQuantity`: units sold from this listing so far. */
  soldQuantity: number | null;
  /** `IN_STOCK`, `LIMITED_STOCK` or `OUT_OF_STOCK`, as eBay sent it. */
  availabilityStatus: string | null;
  watchCount: number | null;
}

const RESERVED = /[,:{}[\]|]/;
const ITEM_ID = /^[\w|.-]{1,200}$/;
const LEGACY_ID = /^\d{1,20}$/;

function term(value: string, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === '' || trimmed.length > 200) throw invalidInput(`eBay search filter ${field} has an empty or long value`, { field });
  // The value is never echoed: stored filters are user data.
  if (RESERVED.test(trimmed)) throw invalidInput(`eBay search filter ${field} contains a reserved character`, { field });
  return trimmed;
}

/** eBay filter instants: UTC, second precision. */
function filterInstant(value: Date | string, field: string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw invalidInput(`eBay search filter ${field} is not a valid instant`, { field });
  return `${date.toISOString().slice(0, 19)}Z`;
}

/**
 * Encodes filters into eBay's `filter` grammar, clauses in a stable order. Null when nothing is
 * filtered. Exported so a caller can see exactly what is sent.
 */
export function encodeSearchFilters(filters: EbaySearchFilters | undefined): string | null {
  if (!filters) return null;
  const clauses: string[] = [];
  const set = (field: string, values: readonly string[]): string => `${field}:{${values.join('|')}}`;

  const { priceMin, priceMax, priceCurrency } = filters;
  if (priceMin !== undefined || priceMax !== undefined) {
    for (const [field, bound] of [['priceMin', priceMin], ['priceMax', priceMax]] as const) {
      if (bound !== undefined && (typeof bound !== 'string' || !DECIMAL.test(bound) || bound.startsWith('-'))) {
        throw invalidInput(`eBay search filter ${field} must be a non-negative decimal string`, { field });
      }
    }
    if (priceCurrency === undefined || !/^[A-Z]{3}$/.test(priceCurrency)) {
      throw invalidInput('eBay search price bounds need priceCurrency (ISO 4217)', { field: 'priceCurrency' });
    }
    if (priceMin !== undefined && priceMax !== undefined && compareDecimals(priceMin, priceMax) > 0) {
      throw invalidInput('eBay search filter priceMin is greater than priceMax');
    }
    clauses.push(`price:[${priceMin ?? ''}..${priceMax ?? ''}]`, `priceCurrency:${priceCurrency}`);
  } else if (priceCurrency !== undefined) {
    throw invalidInput('eBay search filter priceCurrency needs a price bound', { field: 'priceCurrency' });
  }

  if (filters.buyingOptions?.length) {
    for (const option of filters.buyingOptions) {
      if (!EBAY_BUYING_OPTIONS.includes(option)) throw invalidInput('unknown eBay buying option', { field: 'buyingOptions' });
    }
    clauses.push(set('buyingOptions', filters.buyingOptions));
  }
  if (filters.conditions?.length) {
    for (const condition of filters.conditions) {
      if (!EBAY_CONDITION_GROUPS.includes(condition)) throw invalidInput('unknown eBay condition group', { field: 'conditions' });
    }
    clauses.push(set('conditions', filters.conditions));
  }
  if (filters.conditionIds?.length) {
    clauses.push(
      set(
        'conditionIds',
        filters.conditionIds.map((id) => {
          const checked = term(id, 'conditionIds');
          if (!/^\d{1,6}$/.test(checked)) throw invalidInput('eBay condition ids are numeric', { field: 'conditionIds' });
          return checked;
        })
      )
    );
  }
  if (filters.sellers?.length) {
    if (filters.sellers.length > EBAY_SEARCH_MAX_SELLERS) {
      throw invalidInput(`eBay takes at most ${EBAY_SEARCH_MAX_SELLERS} sellers in one filter`, { field: 'sellers' });
    }
    clauses.push(set('sellers', filters.sellers.map((seller) => term(seller, 'sellers'))));
  }
  if (filters.listedAfter !== undefined) {
    clauses.push(`itemStartDate:[${filterInstant(filters.listedAfter, 'listedAfter')}..]`);
  }
  return clauses.length > 0 ? clauses.join(',') : null;
}

function offsetFromToken(token: string): number {
  if (!/^\d{1,5}$/.test(token)) throw invalidInput('the eBay search page token was not issued by this client');
  const offset = Number(token);
  if (offset > EBAY_SEARCH_MAX_OFFSET) throw invalidInput(`eBay search cannot page past offset ${EBAY_SEARCH_MAX_OFFSET}`);
  return offset;
}

/** Validates a search and builds its query parameters. Nothing is sent for a search eBay would refuse. */
export function searchQuery(input: EbaySearchInput): Record<string, string> {
  const query = input.query?.trim() ?? '';
  const categoryId = input.categoryId?.trim() ?? '';
  if (query === '' && categoryId === '') {
    throw invalidInput('an eBay search needs a query or a categoryId; eBay refuses a filter-only search');
  }
  if (query.length > 350) throw invalidInput('the eBay search query is too long');
  if (categoryId !== '' && !/^\d{1,12}$/.test(categoryId)) throw invalidInput('the eBay category id is numeric');
  if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > EBAY_SEARCH_MAX_LIMIT)) {
    throw invalidInput(`the eBay search limit must be an integer from 1 to ${EBAY_SEARCH_MAX_LIMIT}`);
  }
  if (input.sort !== undefined && !EBAY_SEARCH_SORTS.includes(input.sort)) throw invalidInput('unknown eBay search sort');
  const offset = input.pageToken === undefined || input.pageToken === null ? undefined : offsetFromToken(input.pageToken);
  const filter = encodeSearchFilters(input.filters);
  return {
    ...(query !== '' ? { q: query } : {}),
    ...(categoryId !== '' ? { category_ids: categoryId } : {}),
    ...(filter !== null ? { filter } : {}),
    ...(input.sort !== undefined ? { sort: input.sort } : {}),
    ...(input.limit !== undefined ? { limit: String(input.limit) } : {}),
    ...(offset !== undefined ? { offset: String(offset) } : {})
  };
}

export function checkItemId(itemId: string): string {
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) throw invalidInput('the eBay item id is malformed');
  return itemId;
}

export function checkLegacyItemId(legacyItemId: string): string {
  if (typeof legacyItemId !== 'string' || !LEGACY_ID.test(legacyItemId)) throw invalidInput('the eBay legacy item id is numeric');
  return legacyItemId;
}

/* ------------------------------------------------------------------ response schemas */

const text = z.string();
const count = z.number().int().nonnegative();
const sellerSchema = z.object({
  username: text.optional(),
  userId: text.optional(),
  feedbackScore: z.number().int().optional(),
  feedbackPercentage: z.string().regex(DECIMAL).optional()
});
const summarySchema = z.object({
  itemId: z.string().regex(ITEM_ID),
  legacyItemId: z.string().regex(LEGACY_ID).optional(),
  listingMarketplaceId: text.optional(),
  title: text.optional(),
  price: amountSchema.optional(),
  currentBidPrice: amountSchema.optional(),
  shippingOptions: z.array(z.object({ shippingCost: amountSchema.optional() })).optional(),
  buyingOptions: z.array(text).optional(),
  itemWebUrl: text.optional(),
  seller: sellerSchema.optional(),
  condition: text.optional(),
  conditionId: text.optional(),
  leafCategoryIds: z.array(text).optional(),
  categories: z.array(z.object({ categoryId: text.optional() })).optional(),
  categoryId: text.optional(),
  itemCreationDate: text.optional(),
  itemEndDate: text.optional()
});
const itemSchema = summarySchema.extend({
  estimatedAvailabilities: z
    .array(
      z.object({
        estimatedAvailableQuantity: count.optional(),
        estimatedSoldQuantity: count.optional(),
        estimatedAvailabilityStatus: text.optional()
      })
    )
    .optional(),
  watchCount: count.optional()
});
export const searchPageSchema = z.object({
  itemSummaries: z.array(z.unknown()).optional(),
  total: count.optional(),
  offset: count.optional(),
  limit: count.optional(),
  next: text.optional(),
  warnings: z.array(z.object({ errorId: z.number().int().optional(), message: text.optional() })).optional()
});
export { itemSchema };

const nonEmpty = (value: string | undefined): string | null => (value === undefined || value === '' ? null : value);

function isoOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}

function mapSummary(raw: z.infer<typeof summarySchema>): EbayListingSummary {
  const seller = raw.seller;
  return {
    itemId: raw.itemId,
    legacyItemId: raw.legacyItemId ?? null,
    marketplaceId: nonEmpty(raw.listingMarketplaceId),
    title: nonEmpty(raw.title),
    askingPrice: money(raw.price),
    currentBidPrice: money(raw.currentBidPrice),
    shippingCost: money(raw.shippingOptions?.[0]?.shippingCost),
    buyingOptions: raw.buyingOptions ?? [],
    itemUrl: nonEmpty(raw.itemWebUrl),
    seller: seller
      ? {
          username: nonEmpty(seller.username),
          userId: nonEmpty(seller.userId),
          feedbackScore: seller.feedbackScore ?? null,
          feedbackPercentage: seller.feedbackPercentage ?? null
        }
      : null,
    condition: nonEmpty(raw.condition),
    conditionId: nonEmpty(raw.conditionId),
    categoryId: nonEmpty(raw.leafCategoryIds?.[0]) ?? nonEmpty(raw.categoryId) ?? nonEmpty(raw.categories?.[0]?.categoryId),
    listedAt: isoOrNull(raw.itemCreationDate),
    endsAt: isoOrNull(raw.itemEndDate)
  };
}

export function mapItem(raw: z.infer<typeof itemSchema>): EbayItem {
  const availability = raw.estimatedAvailabilities?.[0];
  return {
    ...mapSummary(raw),
    availableQuantity: availability?.estimatedAvailableQuantity ?? null,
    soldQuantity: availability?.estimatedSoldQuantity ?? null,
    availabilityStatus: nonEmpty(availability?.estimatedAvailabilityStatus),
    watchCount: raw.watchCount ?? null
  };
}

/** The next offset, from eBay's `next` link, else `offset + returned`. */
function nextOffset(next: string | undefined, offset: number | null, returned: number): number | null {
  if (!next) return null;
  const linked = /[?&]offset=(\d{1,9})(?:&|$)/.exec(next)?.[1];
  return linked !== undefined ? Number(linked) : (offset ?? 0) + returned;
}

export function mapSearchPage(
  body: z.infer<typeof searchPageSchema>,
  skipped: (index: number) => void,
  keepRaw = false
): EbaySearchPage {
  const rows = body.itemSummaries ?? [];
  const listings: EbayListingSummary[] = [];
  rows.forEach((row, index) => {
    const parsed = summarySchema.safeParse(row);
    if (parsed.success) listings.push(keepRaw ? { ...mapSummary(parsed.data), raw: row } : mapSummary(parsed.data));
    else skipped(index);
  });
  const offset = body.offset ?? null;
  const next = nextOffset(body.next, offset, rows.length);
  const windowExhausted = next !== null && next > EBAY_SEARCH_MAX_OFFSET;
  return {
    listings,
    total: body.total ?? null,
    offset,
    limit: body.limit ?? null,
    nextPageToken: next === null || windowExhausted ? null : String(next),
    windowExhausted,
    rows: rows.length,
    warnings: (body.warnings ?? []).map((warning) => ({
      errorId: warning.errorId ?? null,
      message: nonEmpty(warning.message)
    }))
  };
}
