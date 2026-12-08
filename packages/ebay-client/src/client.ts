import { assertHeaderSafe, createRateBudget, ProviderError, type FetchLike, type HttpResult, type RateBudget } from '@formless63/provider-http';

import {
  checkItemId,
  checkLegacyItemId,
  EBAY_SEARCH_MAX_LIMIT,
  EBAY_SEARCH_MAX_OFFSET,
  EBAY_WARNING_UNKNOWN_SELLER,
  itemSchema,
  mapItem,
  mapSearchPage,
  searchPageSchema,
  searchQuery,
  type EbayItem,
  type EbayListingSummary,
  type EbaySearchFilters,
  type EbaySearchInput,
  type EbaySearchPage,
  type EbaySearchSort,
  type EbaySearchWarning
} from './browse.ts';
import { EbayError, invalidInput, PROVIDER } from './errors.ts';
import {
  buildConsentUrl,
  checkScopes,
  DEFAULT_REFRESH_SKEW_MS,
  EBAY_ENVIRONMENTS,
  EBAY_SCOPE_BASE,
  EBAY_TOKEN_PATH,
  ebayApiOrigin,
  parseEbayUserToken,
  refreshTokenExpired,
  tokenResponseSchema,
  userTokenFromResponse,
  userTokenNeedsRefresh,
  type ConsentUrlInput,
  type EbayEnvironment,
  type EbayUserToken
} from './oauth.ts';
import {
  checkOrderId,
  EBAY_ORDERS_MAX_LIMIT,
  fulfillmentsSchema,
  mapFulfillments,
  mapOrder,
  orderSchema,
  ordersPageSchema,
  ordersQuery,
  type EbayOrder,
  type EbayOrdersQuery,
  type EbayShippingFulfillment
} from './orders.ts';
import {
  EBAY_TRADING_COMPATIBILITY_LEVEL,
  EBAY_TRADING_PATH,
  EBAY_TRADING_SITE_IDS,
  EBAY_WATCHLIST_MAX_PER_PAGE,
  EBAY_WON_LIST_MAX_DAYS,
  groupPurchases,
  isTradingAuthFailure,
  mapWatchlist,
  mapWonListPage,
  readTradingResponse,
  tradingFailureError,
  watchlistRequest,
  wonListRequest,
  type EbayPurchase,
  type EbayWatchlistItem,
  type TradingPage
} from './trading.ts';
import { createTransport } from './transport.ts';

export interface EbayClientOptions {
  /** Required, never defaulted: pointing at production must be deliberate. */
  environment: EbayEnvironment;
  /** The keyset's App ID (the OAuth client id). */
  clientId: string;
  /** The keyset's Cert ID (the OAuth client secret). */
  clientSecret: string;
  /** The keyset's RuName ("eBay Redirect URL name"). Needed for user consent only. */
  ruName?: string;
  /** Browse marketplace and Trading site. Default `EBAY_US`. */
  marketplaceId?: string;
  fetch?: FetchLike;
  /** Per request. Default 20 000. */
  timeoutMs?: number;
  /** Per answer. Default 8 MiB. */
  maxResponseBytes?: number;
  /**
   * Every request, token exchanges included, takes one token from this budget first. Pass one budget to
   * every client that shares a keyset. Default: 5 burst, 1 per second, private to this client.
   */
  rateBudget?: RateBudget;
  /** Told about search or watch-list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
  /** Test seam for token expiry. */
  now?: () => number;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface EbayUserSession {
  /** The stored token. */
  token: EbayUserToken;
  /**
   * Called with the new token after every refresh, before the call that needed it continues. Store it:
   * the previous access token stops working. A rejection fails that call.
   */
  onTokenRefreshed?: (token: EbayUserToken) => void | Promise<void>;
  /** Refresh this long before the access token expires. Default 5 minutes. */
  refreshSkewMs?: number;
}

export interface EbaySearchAllResult {
  listings: EbayListingSummary[];
  total: number | null;
  pages: number;
  warnings: EbaySearchWarning[];
  /** False when `maxItems` or eBay's 10 000-item window stopped the walk before eBay ran out. */
  complete: boolean;
}

export interface EbaySellerListingsInput {
  /** The seller's user name, as eBay spells it. */
  seller: string;
  /** Narrowing keywords; also anchors the search. */
  query?: string;
  /** Anchors the search. Default `0`, see the README. */
  categoryId?: string;
  filters?: Omit<EbaySearchFilters, 'sellers'>;
  /** Default `newlyListed`. */
  sort?: EbaySearchSort;
  limit?: number;
  pageToken?: string | null;
}

export interface EbayOrdersPage {
  orders: EbayOrder[];
  total: number | null;
  offset: number;
  limit: number;
  /** The offset of the next page; null on the last page. */
  nextOffset: number | null;
}

export interface EbayOrdersResult {
  orders: EbayOrder[];
  pages: number;
  /** False when `maxPages` stopped the walk early. */
  complete: boolean;
  /**
   * The latest `lastModifiedAt` seen. Pass it as `modifiedSince` next time: the bound is inclusive, so
   * the boundary order is read again rather than missed.
   */
  watermark: string | null;
}

export interface EbayTradingPageResult<T> {
  items: T[];
  pageNumber: number;
  totalPages: number | null;
  totalEntries: number | null;
  hasMore: boolean;
}

export interface EbayUserClient {
  /** The token in use now, including any refresh. */
  currentToken(): EbayUserToken;
  /** Refreshes now, whatever the expiry. */
  refresh(options?: RequestOptions): Promise<EbayUserToken>;
  /** One page of the seller's orders (Sell Fulfillment). Needs the `sell.fulfillment.readonly` scope. */
  getOrders(query?: EbayOrdersQuery, options?: RequestOptions): Promise<EbayOrdersPage>;
  /** Every page, up to `maxPages` (default 50). Orders are de-duplicated by id. */
  listOrders(query?: Omit<EbayOrdersQuery, 'offset'> & { maxPages?: number }, options?: RequestOptions): Promise<EbayOrdersResult>;
  /** Null when eBay does not know the order. */
  getOrder(orderId: string, options?: RequestOptions & { taxBreakdown?: boolean }): Promise<EbayOrder | null>;
  getShippingFulfillments(orderId: string, options?: RequestOptions): Promise<EbayShippingFulfillment[]>;
  /** One page of the user's watch list (Trading `GetMyeBayBuying`). */
  getWatchlistPage(
    input?: { pageNumber?: number; entriesPerPage?: number },
    options?: RequestOptions
  ): Promise<EbayTradingPageResult<EbayWatchlistItem>>;
  /** Every page, up to `maxPages` (default 20). Items are de-duplicated by id. */
  getWatchlist(input?: { entriesPerPage?: number; maxPages?: number }, options?: RequestOptions): Promise<{ items: EbayWatchlistItem[]; pages: number; complete: boolean }>;
  /** The user's won items, grouped into purchases (Trading `GetMyeBayBuying` `WonList`). */
  getPurchases(
    input?: { durationInDays?: number; entriesPerPage?: number; maxPages?: number },
    options?: RequestOptions
  ): Promise<{ purchases: EbayPurchase[]; pages: number; complete: boolean }>;
}

export interface EbayClient {
  readonly environment: EbayEnvironment;
  readonly marketplaceId: string;
  /** The consent URL for a user. Pure: no request. */
  consentUrl(input: ConsentUrlInput): string;
  /** Exchanges the `code` from the consent callback for a user token. Store the result. */
  exchangeCode(input: { code: string; scopes?: readonly string[] }, options?: RequestOptions): Promise<EbayUserToken>;
  /** Exchanges a stored token's refresh token for a new access token. */
  refreshUserToken(token: EbayUserToken, options?: RequestOptions): Promise<EbayUserToken>;
  /** Gets (or reuses) the application token and reports when it expires: a cheap check of the keyset. */
  checkApplicationToken(options?: RequestOptions): Promise<{ expiresAt: string }>;
  /** One page of a Browse search (application token). */
  searchListings(input: EbaySearchInput, options?: RequestOptions): Promise<EbaySearchPage>;
  /** Pages a search until `maxItems` listings or the end. */
  searchAllListings(input: Omit<EbaySearchInput, 'pageToken'> & { maxItems: number }, options?: RequestOptions): Promise<EbaySearchAllResult>;
  /** One page of a seller's live listings. Refuses a page where eBay dropped the seller filter. */
  sellerListings(input: EbaySellerListingsInput, options?: RequestOptions): Promise<EbaySearchPage>;
  allSellerListings(input: Omit<EbaySellerListingsInput, 'pageToken'> & { maxItems: number }, options?: RequestOptions): Promise<EbaySearchAllResult>;
  /** Browse `getItem` by RESTful id. Null when eBay does not know it or it is no longer live. */
  getItem(itemId: string, options?: RequestOptions): Promise<EbayItem | null>;
  /** Browse `getItemByLegacyId`. Null when eBay does not know it or it is no longer live. */
  getItemByLegacyId(legacyItemId: string, options?: RequestOptions & { legacyVariationId?: string }): Promise<EbayItem | null>;
  /** A client acting as one user, with the caller's stored token. */
  forUser(session: EbayUserSession): EbayUserClient;
}

/** Re-exchange the application token this long before eBay says it expires. */
const APP_TOKEN_MARGIN_MS = 60_000;

function asciiBase64(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}

function aborted(operation: string): EbayError {
  return new EbayError({ kind: 'aborted', message: 'the eBay request was aborted', operation });
}

/** Lets one caller stop waiting on a shared promise without cancelling it for the others. */
function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, operation: string): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(aborted(operation));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted(operation));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      }
    );
  });
}

function positiveInt(value: number | undefined, fallback: number, max: number, label: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > max) {
    throw invalidInput(`${label} must be an integer from 1 to ${max}`);
  }
  return result;
}

/**
 * A read-only eBay client. The only POST requests it makes are OAuth token exchanges and Trading reads
 * (Trading takes every call as a POST). Nothing is stored: user tokens belong to the caller.
 */
export function createEbayClient(options: EbayClientOptions): EbayClient {
  if (!EBAY_ENVIRONMENTS.includes(options?.environment)) {
    throw invalidInput('the eBay environment must be "production" or "sandbox"');
  }
  const environment = options.environment;
  let clientId: string;
  let clientSecret: string;
  try {
    clientId = assertHeaderSafe(PROVIDER, 'client id (App ID)', options.clientId);
    clientSecret = assertHeaderSafe(PROVIDER, 'client secret (Cert ID)', options.clientSecret);
  } catch (error) {
    if (error instanceof ProviderError) throw invalidInput(error.message);
    throw error;
  }
  const ruName = options.ruName === undefined ? null : options.ruName.trim();
  if (ruName !== null && !/^[\w.-]{1,255}$/.test(ruName)) throw invalidInput('the eBay RuName is malformed');
  const marketplaceId = options.marketplaceId ?? 'EBAY_US';
  if (!/^EBAY_[A-Z_]{2,12}$/.test(marketplaceId)) throw invalidInput('the eBay marketplace id is malformed');
  const now = options.now ?? Date.now;
  const skipped = (operation: string) => (index: number) => options.onSkipped?.({ operation, index });

  const transport = createTransport({
    baseUrl: ebayApiOrigin(environment),
    rateBudget: options.rateBudget ?? createRateBudget({ provider: PROVIDER, capacity: 5, refillPerSecond: 1 }),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
  });
  const basicValue = asciiBase64(`${clientId}:${clientSecret}`);
  const basic = `Basic ${basicValue}`;
  transport.addSecret(clientSecret);
  transport.addSecret(basicValue);

  async function tokenRequest(operation: string, form: Record<string, string>, signal: AbortSignal | undefined) {
    const result = await transport.send({ operation, path: EBAY_TOKEN_PATH, headers: { authorization: basic }, form, signal });
    const token = transport.json(result, operation, tokenResponseSchema);
    transport.addSecret(token.access_token);
    if (token.refresh_token) transport.addSecret(token.refresh_token);
    return token;
  }

  /* ---------------------------------------------------------------- application token */

  let appToken: { value: string; expiresAt: number } | null = null;
  let appExchange: Promise<{ value: string; expiresAt: number }> | null = null;

  function applicationToken(signal: AbortSignal | undefined, force = false): Promise<{ value: string; expiresAt: number }> {
    if (!force && appToken && appToken.expiresAt - APP_TOKEN_MARGIN_MS > now()) return Promise.resolve(appToken);
    // One exchange for every concurrent caller. It runs without any one caller's signal, so a caller
    // that gives up does not fail the others.
    appExchange ??= (async () => {
      try {
        const token = await tokenRequest('oauth.applicationToken', { grant_type: 'client_credentials', scope: EBAY_SCOPE_BASE }, undefined);
        appToken = { value: token.access_token, expiresAt: now() + token.expires_in * 1000 };
        return appToken;
      } finally {
        appExchange = null;
      }
    })();
    return withSignal(appExchange, signal, 'oauth.applicationToken');
  }

  /** A Browse GET with the application token, exchanged again once if eBay refuses it as expired. */
  async function appGet(operation: string, path: string, query: Record<string, string>, signal: AbortSignal | undefined): Promise<HttpResult> {
    let used = await applicationToken(signal);
    for (let attempt = 0; ; attempt += 1) {
      const result = await transport.send({
        operation,
        path,
        query,
        headers: { authorization: `Bearer ${used.value}`, 'x-ebay-c-marketplace-id': marketplaceId },
        signal
      });
      if (result.status !== 401 || attempt > 0) return result;
      if (appToken?.value === used.value) appToken = null;
      used = await applicationToken(signal, appToken === null);
    }
  }

  async function search(input: EbaySearchInput, signal: AbortSignal | undefined): Promise<EbaySearchPage> {
    const query = searchQuery(input);
    const operation = 'browse.search';
    const result = await appGet(operation, '/buy/browse/v1/item_summary/search', query, signal);
    return mapSearchPage(transport.json(result, operation, searchPageSchema), skipped(operation));
  }

  async function searchAll(
    input: Omit<EbaySearchInput, 'pageToken'> & { maxItems: number },
    check: (page: EbaySearchPage) => void,
    signal: AbortSignal | undefined
  ): Promise<EbaySearchAllResult> {
    const { maxItems, ...rest } = input;
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw invalidInput('maxItems must be a positive integer');
    // eBay wants every offset to be a multiple of the page size, so the size stays fixed.
    const limit = positiveInt(rest.limit, Math.min(EBAY_SEARCH_MAX_LIMIT, maxItems), EBAY_SEARCH_MAX_LIMIT, 'the eBay search limit');
    const listings: EbayListingSummary[] = [];
    const warnings: EbaySearchWarning[] = [];
    let pageToken: string | null = null;
    let total: number | null = null;
    let pages = 0;
    for (;;) {
      const page = await search({ ...rest, limit, pageToken }, signal);
      pages += 1;
      check(page);
      total ??= page.total;
      listings.push(...page.listings);
      warnings.push(...page.warnings);
      pageToken = page.nextPageToken;
      if (pageToken === null) return { listings: listings.slice(0, maxItems), total, pages, warnings, complete: listings.length <= maxItems };
      if (listings.length >= maxItems || Number(pageToken) > EBAY_SEARCH_MAX_OFFSET) {
        return { listings: listings.slice(0, maxItems), total, pages, warnings, complete: false };
      }
    }
  }

  function sellerInput(input: EbaySellerListingsInput): EbaySearchInput {
    const seller = typeof input.seller === 'string' ? input.seller.trim() : '';
    if (seller === '') throw invalidInput('a seller user name is required');
    const query = input.query?.trim();
    const categoryId = input.categoryId?.trim();
    return {
      ...(query ? { query } : {}),
      // eBay needs an anchor even when the seller filter decides the result.
      ...(categoryId ? { categoryId } : query ? {} : { categoryId: '0' }),
      filters: { ...input.filters, sellers: [seller] },
      sort: input.sort ?? 'newlyListed',
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.pageToken !== undefined ? { pageToken: input.pageToken } : {})
    };
  }

  const sellerApplied = (page: EbaySearchPage): void => {
    if (page.warnings.some((warning) => warning.errorId === EBAY_WARNING_UNKNOWN_SELLER)) {
      throw new EbayError({
        kind: 'invalid_request',
        code: 'unknown_seller',
        message: 'eBay does not recognize the seller and ignored the seller filter',
        operation: 'browse.search',
        providerCode: String(EBAY_WARNING_UNKNOWN_SELLER)
      });
    }
  };

  async function getItemBy(operation: string, path: string, query: Record<string, string>, signal: AbortSignal | undefined): Promise<EbayItem | null> {
    const result = await appGet(operation, path, query, signal);
    if (result.status === 404) return null;
    if (result.status >= 400) {
      const error = transport.refusal(result, operation);
      if (error.kind === 'not_found') return null;
      throw error;
    }
    return mapItem(transport.json(result, operation, itemSchema));
  }

  /* ---------------------------------------------------------------- user sessions */

  function forUser(session: EbayUserSession): EbayUserClient {
    let current = parseEbayUserToken(session.token);
    const skewMs = session.refreshSkewMs ?? DEFAULT_REFRESH_SKEW_MS;
    if (!Number.isFinite(skewMs) || skewMs < 0) throw invalidInput('refreshSkewMs must be a non-negative number');
    transport.addSecret(current.accessToken);
    transport.addSecret(current.refreshToken);
    let refreshing: Promise<EbayUserToken> | null = null;
    const copy = (token: EbayUserToken): EbayUserToken => ({ ...token, scopes: [...token.scopes] });

    function refresh(signal: AbortSignal | undefined): Promise<EbayUserToken> {
      // One refresh for every concurrent caller, so a burst of calls is not a burst of logins.
      refreshing ??= (async () => {
        try {
          if (refreshTokenExpired(current, now())) {
            throw new EbayError({
              kind: 'unauthorized',
              code: 'consent_required',
              message: 'the eBay refresh token has expired; the user must consent again',
              operation: 'oauth.refresh'
            });
          }
          const started = now();
          const response = await tokenRequest(
            'oauth.refresh',
            { grant_type: 'refresh_token', refresh_token: current.refreshToken, scope: current.scopes.join(' ') },
            undefined
          );
          const next = userTokenFromResponse(response, { now: started, scopes: current.scopes, previous: current });
          current = next;
          await session.onTokenRefreshed?.(copy(next));
          return copy(next);
        } finally {
          refreshing = null;
        }
      })();
      return withSignal(refreshing, signal, 'oauth.refresh');
    }

    async function fresh(signal: AbortSignal | undefined): Promise<string> {
      if (userTokenNeedsRefresh(current, { now: now(), skewMs })) await refresh(signal);
      return current.accessToken;
    }

    /** Runs a user request; on an auth refusal, refreshes once and repeats it (reads only). */
    async function asUser<T>(
      run: (accessToken: string) => Promise<T>,
      refused: (value: T) => boolean,
      signal: AbortSignal | undefined
    ): Promise<T> {
      const token = await fresh(signal);
      const first = await run(token);
      if (!refused(first)) return first;
      if (current.accessToken === token) await refresh(signal);
      return run(current.accessToken);
    }

    const restGet = (operation: string, path: string, query: Record<string, string>, signal: AbortSignal | undefined) =>
      asUser(
        (accessToken) => transport.send({ operation, path, query, headers: { authorization: `Bearer ${accessToken}` }, signal }),
        (result) => result.status === 401,
        signal
      );

    const siteId = EBAY_TRADING_SITE_IDS[marketplaceId];

    async function trading(callName: string, operation: string, body: string, signal: AbortSignal | undefined) {
      if (siteId === undefined) {
        throw new EbayError({
          kind: 'invalid_input',
          code: 'marketplace_unsupported',
          message: 'the configured eBay marketplace has no Trading site id',
          operation
        });
      }
      const response = await asUser(
        async (accessToken) => {
          const result = await transport.send({
            operation,
            path: EBAY_TRADING_PATH,
            headers: {
              accept: 'text/xml',
              'x-ebay-api-call-name': callName,
              'x-ebay-api-siteid': String(siteId),
              'x-ebay-api-compatibility-level': EBAY_TRADING_COMPATIBILITY_LEVEL,
              'x-ebay-api-iaf-token': accessToken
            },
            xml: body,
            signal
          });
          if (result.status !== 200) throw transport.refusal(result, operation);
          return readTradingResponse(result.text, callName, operation, transport.maxResponseBytes);
        },
        (answer) => answer.failure !== null && isTradingAuthFailure(answer.failure),
        signal
      );
      if (response.failure) throw tradingFailureError(response.failure, operation, (text) => transport.safeText(text));
      return response.root;
    }

    const pageResult = <T>(items: T[], page: TradingPage, perPage: number, rawCount: number): EbayTradingPageResult<T> => ({
      items,
      pageNumber: page.pageNumber,
      totalPages: page.totalPages,
      totalEntries: page.totalEntries,
      hasMore: page.totalPages !== null ? page.pageNumber < page.totalPages : rawCount >= perPage
    });

    async function watchlistPage(input: { pageNumber?: number; entriesPerPage?: number }, signal: AbortSignal | undefined) {
      const pageNumber = positiveInt(input.pageNumber, 1, 100_000, 'the watch list page number');
      const perPage = positiveInt(input.entriesPerPage, 100, EBAY_WATCHLIST_MAX_PER_PAGE, 'entriesPerPage');
      const operation = 'trading.watchlist';
      const root = await trading('GetMyeBayBuying', operation, watchlistRequest(pageNumber, perPage), signal);
      const { items, page, rows } = mapWatchlist(root, pageNumber, skipped(operation));
      return pageResult(items, page, perPage, rows);
    }

    async function ordersPage(query: EbayOrdersQuery, signal: AbortSignal | undefined): Promise<EbayOrdersPage> {
      const operation = 'fulfillment.getOrders';
      const params = ordersQuery(query);
      const body = transport.json(await restGet(operation, '/sell/fulfillment/v1/order', params, signal), operation, ordersPageSchema);
      const orders = (body.orders ?? []).map((raw) => {
        const parsed = orderSchema.safeParse(raw);
        // An unreadable order fails the page: skipping it would move a sync watermark past it.
        if (!parsed.success) throw new EbayError({ kind: 'invalid_response', message: `the eBay answer to ${operation} has a malformed order`, operation, status: 200 });
        return mapOrder(parsed.data);
      });
      const offset = body.offset ?? Number(params['offset']);
      const limit = body.limit ?? Number(params['limit']);
      const total = body.total ?? null;
      const more = body.next !== undefined && body.next !== '' ? true : total !== null && offset + orders.length < total;
      return { orders, total, offset, limit, nextOffset: more && orders.length > 0 ? offset + orders.length : null };
    }

    return {
      currentToken: () => copy(current),
      refresh: (requestOptions = {}) => refresh(requestOptions.signal),
      getOrders: (query = {}, requestOptions = {}) => ordersPage(query, requestOptions.signal),
      async listOrders(query = {}, requestOptions = {}) {
        const { maxPages: max, ...rest } = query;
        const maxPages = positiveInt(max, 50, 10_000, 'maxPages');
        const byId = new Map<string, EbayOrder>();
        let watermark: string | null = null;
        let offset = 0;
        for (let pages = 1; ; pages += 1) {
          const page = await ordersPage({ ...rest, limit: rest.limit ?? EBAY_ORDERS_MAX_LIMIT, offset }, requestOptions.signal);
          for (const order of page.orders) {
            if (!byId.has(order.orderId)) byId.set(order.orderId, order);
            if (order.lastModifiedAt !== null && (watermark === null || order.lastModifiedAt > watermark)) watermark = order.lastModifiedAt;
          }
          if (page.nextOffset === null) return { orders: [...byId.values()], pages, complete: true, watermark };
          if (pages >= maxPages) return { orders: [...byId.values()], pages, complete: false, watermark };
          offset = page.nextOffset;
        }
      },
      async getOrder(orderId, requestOptions = {}) {
        const operation = 'fulfillment.getOrder';
        const path = `/sell/fulfillment/v1/order/${encodeURIComponent(checkOrderId(orderId))}`;
        const result = await restGet(operation, path, requestOptions.taxBreakdown ? { fieldGroups: 'TAX_BREAKDOWN' } : {}, requestOptions.signal);
        if (result.status === 404) return null;
        return mapOrder(transport.json(result, operation, orderSchema));
      },
      async getShippingFulfillments(orderId, requestOptions = {}) {
        const operation = 'fulfillment.getShippingFulfillments';
        const path = `/sell/fulfillment/v1/order/${encodeURIComponent(checkOrderId(orderId))}/shipping_fulfillment`;
        const result = await restGet(operation, path, {}, requestOptions.signal);
        return mapFulfillments(transport.json(result, operation, fulfillmentsSchema));
      },
      getWatchlistPage: (input = {}, requestOptions = {}) => watchlistPage(input, requestOptions.signal),
      async getWatchlist(input = {}, requestOptions = {}) {
        const maxPages = positiveInt(input.maxPages, 20, 1000, 'maxPages');
        const items: EbayWatchlistItem[] = [];
        const seen = new Set<string>();
        for (let pageNumber = 1; ; pageNumber += 1) {
          const page = await watchlistPage(
            { pageNumber, ...(input.entriesPerPage === undefined ? {} : { entriesPerPage: input.entriesPerPage }) },
            requestOptions.signal
          );
          for (const item of page.items) {
            if (seen.has(item.legacyItemId)) continue;
            seen.add(item.legacyItemId);
            items.push(item);
          }
          if (!page.hasMore || page.items.length === 0) return { items, pages: pageNumber, complete: true };
          if (pageNumber >= maxPages) return { items, pages: pageNumber, complete: false };
        }
      },
      async getPurchases(input = {}, requestOptions = {}) {
        const maxPages = positiveInt(input.maxPages, 20, 1000, 'maxPages');
        const perPage = positiveInt(input.entriesPerPage, 100, EBAY_WATCHLIST_MAX_PER_PAGE, 'entriesPerPage');
        const days = input.durationInDays === undefined ? null : positiveInt(input.durationInDays, 1, EBAY_WON_LIST_MAX_DAYS, 'durationInDays');
        const operation = 'trading.wonList';
        const entries: ReturnType<typeof mapWonListPage>['entries'] = [];
        for (let pageNumber = 1; ; pageNumber += 1) {
          const root = await trading('GetMyeBayBuying', operation, wonListRequest(pageNumber, perPage, days), requestOptions.signal);
          const { entries: found, page } = mapWonListPage(root, pageNumber);
          entries.push(...found);
          const hasMore = page.totalPages !== null ? pageNumber < page.totalPages : found.length >= perPage;
          // Grouped once at the end: one checkout's lines can fall on different pages.
          if (!hasMore || found.length === 0) return { purchases: groupPurchases(entries, operation), pages: pageNumber, complete: true };
          if (pageNumber >= maxPages) return { purchases: groupPurchases(entries, operation), pages: pageNumber, complete: false };
        }
      }
    };
  }

  return {
    environment,
    marketplaceId,
    consentUrl: (input) => buildConsentUrl({ environment, clientId, ruName }, input),
    async exchangeCode(input, requestOptions = {}) {
      if (ruName === null) throw invalidInput('exchanging an eBay consent code needs the keyset RuName (ruName option)');
      const code = typeof input?.code === 'string' ? input.code.trim() : '';
      if (code === '' || code.length > 4096 || /[\u0000-\u001f\u007f]/.test(code)) throw invalidInput('the eBay authorization code is missing or malformed');
      transport.addSecret(code);
      const scopes = checkScopes(input.scopes, [EBAY_SCOPE_BASE]);
      const started = now();
      const response = await tokenRequest(
        'oauth.exchangeCode',
        { grant_type: 'authorization_code', code, redirect_uri: ruName },
        requestOptions.signal
      );
      return userTokenFromResponse(response, { now: started, scopes });
    },
    refreshUserToken: async (token, requestOptions = {}) => forUser({ token }).refresh(requestOptions),
    async checkApplicationToken(requestOptions = {}) {
      const token = await applicationToken(requestOptions.signal);
      return { expiresAt: new Date(token.expiresAt).toISOString() };
    },
    searchListings: (input, requestOptions = {}) => search(input, requestOptions.signal),
    searchAllListings: (input, requestOptions = {}) => searchAll(input, () => undefined, requestOptions.signal),
    async sellerListings(input, requestOptions = {}) {
      const page = await search(sellerInput(input), requestOptions.signal);
      sellerApplied(page);
      return page;
    },
    async allSellerListings(input, requestOptions = {}) {
      const { maxItems, ...rest } = input;
      return searchAll({ ...(sellerInput(rest) as Omit<EbaySearchInput, 'pageToken'>), maxItems }, sellerApplied, requestOptions.signal);
    },
    getItem: async (itemId, requestOptions = {}) =>
      getItemBy('browse.getItem', `/buy/browse/v1/item/${encodeURIComponent(checkItemId(itemId))}`, {}, requestOptions.signal),
    async getItemByLegacyId(legacyItemId, requestOptions = {}) {
      const query: Record<string, string> = { legacy_item_id: checkLegacyItemId(legacyItemId) };
      if (requestOptions.legacyVariationId !== undefined) query['legacy_variation_id'] = checkLegacyItemId(requestOptions.legacyVariationId);
      return getItemBy('browse.getItemByLegacyId', '/buy/browse/v1/item/get_item_by_legacy_id', query, requestOptions.signal);
    },
    forUser
  };
}
