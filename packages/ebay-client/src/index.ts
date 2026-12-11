export { createEbayClient } from './client.ts';
export type {
  EbayClient,
  EbayClientOptions,
  EbayOrdersPage,
  EbayOrdersResult,
  EbaySearchAllResult,
  EbaySellerListingsInput,
  EbayTradingPageResult,
  EbayUserClient,
  EbayUserSession,
  RequestOptions
} from './client.ts';

export { EbayError } from './errors.ts';
export type { EbayErrorCode } from './errors.ts';

export type { EbayAmount, EbayMoney } from './money.ts';

export {
  createConsentState,
  DEFAULT_REFRESH_SKEW_MS,
  EBAY_SCOPE_BASE,
  EBAY_SCOPE_SELL_FULFILLMENT_READONLY,
  parseEbayUserToken,
  refreshTokenExpired,
  tokenRefreshAt,
  userTokenNeedsRefresh,
  verifyConsentState
} from './oauth.ts';
export type { ConsentState, ConsentUrlInput, EbayEnvironment, EbayUserToken } from './oauth.ts';

export {
  EBAY_BUYING_OPTIONS,
  EBAY_CONDITION_GROUPS,
  EBAY_SEARCH_MAX_LIMIT,
  EBAY_SEARCH_MAX_OFFSET,
  EBAY_SEARCH_MAX_SELLERS,
  EBAY_SEARCH_SORTS,
  EBAY_WARNING_FILTER_IGNORED,
  EBAY_WARNING_SORT_IGNORED,
  EBAY_WARNING_UNKNOWN_SELLER,
  encodeSearchFilters
} from './browse.ts';
export type {
  EbayBuyingOption,
  EbayConditionGroup,
  EbayItem,
  EbayListingSummary,
  EbaySearchFilters,
  EbaySearchInput,
  EbaySearchPage,
  EbaySearchSort,
  EbaySearchWarning,
  EbaySeller
} from './browse.ts';

export {
  EBAY_CANCEL_STATES,
  EBAY_FULFILLMENT_STATUSES,
  EBAY_ORDERS_MAX_LIMIT,
  EBAY_PAYMENT_STATUSES,
  EBAY_REFUND_STATUSES,
  ordersQuery
} from './orders.ts';
export type {
  EbayCancelState,
  EbayFulfillmentStatus,
  EbayOrder,
  EbayOrderLine,
  EbayOrdersQuery,
  EbayPaymentStatus,
  EbayRefund,
  EbayRefundStatus,
  EbayShippingFulfillment,
  Status
} from './orders.ts';

export { EBAY_TRADING_COMPATIBILITY_LEVEL, EBAY_TRADING_SITE_IDS } from './trading.ts';
export type { EbayPurchase, EbayPurchaseLine, EbayWatchlistItem } from './trading.ts';

export { EBAY_SCOPE_SELL_LISTING, EBAY_SCOPE_SELL_LISTING_READ } from './listings.ts';
export type {
  EbayListingMethods,
  EbayListingCreateInput,
  EbayListingRevisionInput,
  EbayListingEndInput,
  EbayListingOperationResult,
  EbayObservedListing,
  EbayListingState
} from './listings.ts';
export {
  EBAY_SCOPE_SELL_ACCOUNT,
  EBAY_SCOPE_SELL_ACCOUNT_READONLY,
  EBAY_SCOPE_SELL_INVENTORY
} from './listing-resources.ts';
export type { EbayListingMetadata, EbayPolicyKind, EbayUploadImage } from './listing-resources.ts';
