# @formless63/ebay-client

A client for eBay's APIs: OAuth with tokens the caller stores, Browse search and item lookups, a
seller's orders and shipments, and a buyer's watch list and won items, and explicit seller listing operations. Amounts are exact decimal strings with
their currency. **Experimental:** tested against synthetic fixtures only (see [Verification](#verification)).

```ts
import { createEbayClient, EBAY_SCOPE_BASE, EBAY_SCOPE_SELL_FULFILLMENT_READONLY } from '@formless63/ebay-client';

const ebay = createEbayClient({ environment: 'production', clientId, clientSecret, ruName });

// Public data, with an application token the client gets and renews by itself.
const page = await ebay.searchListings({ query: 'brass lamp', filters: { priceMax: '80.00', priceCurrency: 'USD' } });

// A user's data, with a token you stored after their consent.
const url = ebay.consentUrl({ state, scopes: [EBAY_SCOPE_BASE, EBAY_SCOPE_SELL_FULFILLMENT_READONLY] });
const token = await ebay.exchangeCode({ code, scopes: [EBAY_SCOPE_BASE, EBAY_SCOPE_SELL_FULFILLMENT_READONLY] });
const seller = ebay.forUser({ token, onTokenRefreshed: (next) => store(next) });
const since = new Date(Date.parse(lastWatermark) - 15 * 60_000).toISOString(); // overlap: see "Incremental order sync"
const { orders, complete, watermark } = await seller.listOrders({ modifiedSince: since });
// Store `watermark` only when `complete`; it is null otherwise.
```

## API

`createEbayClient({ environment, clientId, clientSecret, ruName?, marketplaceId?, fetch?, timeoutMs?, maxResponseBytes?, rateBudget?, onSkipped? })`

- `environment` is required (`production` or `sandbox`); there is no default. `clientId` and `clientSecret` are the
  keyset's App ID and Cert ID. `ruName` is needed only for user consent. `marketplaceId` defaults to `EBAY_US`.
- Every method takes `{ signal }` last. Every request has a timeout (default 20 s) and a size limit (default 8 MiB).

Application token (Browse):

| Method | Returns |
| --- | --- |
| `searchListings(input)` | One page: `listings`, `total`, `offset`, `limit`, `nextPageToken` (pass back as `pageToken`; null at the end), `warnings` |
| `searchAllListings({ ...input, maxItems })` | Pages until `maxItems` or the end, de-duplicated by `itemId`; `complete` is false when `maxItems`, eBay's 10 000-item window, an empty page or a non-advancing `next` link stopped it |
| `sellerListings({ seller, query?, categoryId?, filters?, sort?, limit?, pageToken? })` / `allSellerListings` | A seller's live listings |
| `getItem(itemId)` / `getItemByLegacyId(legacyId, { legacyVariationId? })` | `EbayItem` or `null` when eBay does not know it |
| `checkApplicationToken()` | `{ expiresAt }`: a cheap check that the keyset works |

`input` is `{ query?, categoryId?, filters?, sort?, limit? }`. A search needs `query` or `categoryId` (eBay refuses
a filter-only search). `filters` is a typed subset of eBay's filter grammar: `priceMin`/`priceMax` (decimal strings,
with `priceCurrency`), `buyingOptions`, `conditions`, `conditionIds`, `sellers`, `listedAfter`. Values containing
the grammar's characters are refused, not escaped. `encodeSearchFilters` shows exactly what is sent.

eBay answers some mistakes with a warning instead of an error: 12002 (a filter was ignored) and 12008 (the sort was
ignored) come back in `warnings`. 12003 (unknown seller) makes eBay drop the seller filter and return unrelated
listings, so `sellerListings` refuses such a page with code `unknown_seller`.

OAuth:

| Method | Does |
| --- | --- |
| `consentUrl({ state, scopes?, prompt?, locale? })` | The authorize URL. No request. `redirect_uri` is the RuName, as eBay requires |
| `exchangeCode({ code, scopes? })` | The consent callback's code for an `EbayUserToken` |
| `refreshUserToken(token)` | A new access token; the refresh token carries forward |
| `forUser({ token, onTokenRefreshed?, refreshSkewMs? })` | A client acting as that user |

`createConsentState(binding)` and `verifyConsentState(state, nonce)` make and check a CSRF `state` bound to what the
consent is for. Keep the nonce server-side; the state carries only a hash of it. `parseEbayUserToken`,
`userTokenNeedsRefresh`, `refreshTokenExpired` and `tokenRefreshAt` help with stored tokens. Scopes:
`EBAY_SCOPE_BASE` (enough for Browse and the Trading reads) and `EBAY_SCOPE_SELL_FULFILLMENT_READONLY` (orders).
Asking for a scope the keyset was not granted makes eBay refuse the whole consent with `invalid_scope`.

User client (`forUser`):

| Method | Returns |
| --- | --- |
| `getOrders(query?)` | One page of the seller's orders: `orders`, `total`, `offset`, `limit`, `nextOffset` |
| `iterateOrders({ ...query, maxPages? })` | An async iterable of pages, so each page can be stored before the next is read |
| `listOrders({ ...query, maxPages? })` | Every page (default cap 50), de-duplicated, with `complete` and `watermark` (null unless `complete`) |
| `getOrder(orderId, { taxBreakdown? })` | `EbayOrder` or `null` |
| `getShippingFulfillments(orderId)` | The shipments the seller recorded |
| `getWatchlistPage({ pageNumber?, entriesPerPage? })` / `getWatchlist({ maxPages? })` | The user's watch list |
| `getPurchases({ durationInDays?, maxPages? })` | The user's won items, grouped by checkout |
| `currentToken()` / `refresh()` | The token in use; refresh now |

`query` is `{ modifiedSince?, modifiedUntil?, createdSince?, createdUntil?, fulfillment?, limit?, offset?, taxBreakdown? }`.
`ordersQuery` shows what is sent. eBay accepts only `NOT_STARTED|IN_PROGRESS` or `FULFILLED|IN_PROGRESS` as a
fulfillment filter, ignores `modified*` when `created*` is set, returns orders up to two years old, and with no
filter only the last 90 days.

### Tokens are the caller's

The client stores nothing. The application token lives in memory and is renewed a minute before it expires;
concurrent calls share one exchange, and a 401 triggers one more exchange and one repeat. A user client refreshes
five minutes before expiry (one refresh for all concurrent calls), calls `onTokenRefreshed` with the new token and
waits for it before continuing. If `onTokenRefreshed` rejects, the call fails with `EbayError` (`unavailable`, code
`token_store_failed`; the caller's own error is not attached, as it may hold the token), and the new token is **not**
adopted: the previous one stays current, so the next call refreshes again and offers the new token again. eBay keeps
the previous access token valid until it expires, so nothing is lost. On a 401 (REST) or an expired-token error (Trading)
it refreshes once and repeats the read. A refresh token that is expired, revoked or refused (`invalid_grant`) is
`unauthorized` with code `consent_required`: only a new consent helps.

### Incremental order sync

Pass the previous `watermark`, less an overlap margin, as `modifiedSince`, and de-duplicate by `orderId` (re-reading
an order is harmless; missing one is not). eBay's date range is inclusive, so the boundary order is read again.

- `watermark` is null unless the walk was `complete`. A partial walk (stopped by `maxPages`) saw a slice of the
  range in eBay's order, not the oldest changes first, so its latest date is not a safe resume point. Keep the
  previous watermark, or page with `iterateOrders` and store progress yourself.
- Overlap: eBay does not document how soon a changed order becomes visible to `lastmodifieddate`, and its Trading
  guide notes that some order line items are recorded by back-end batch jobs, a short while after the sale. Start
  each sync **15 minutes** before the last watermark. That margin is a recommendation, not an eBay figure; widen it
  if orders turn up late.
- A malformed order fails its whole page (`invalid_response`) instead of being skipped, so a watermark never moves
  past an order that was not read.

## Money

Amounts are `EbayMoney`: `{ value, currency, convertedFrom }`, `value` being the decimal string eBay sent (`"0.10"`
stays `"0.10"`), never a float. A number where eBay documents a string fails validation. `convertedFrom` keeps the
pre-conversion amount when eBay converted it.

The three kinds of price stay apart:

- **Asking prices**: `askingPrice` and `currentBidPrice` on Browse listings, `currentPrice` on the watch list. A live
  listing's price, not a sale.
- **Completed transactions**: order amounts and won-item prices. Fields marked "derived" (`unitPrice`, `refunded`,
  `tax`, `collectAndRemitTax`, `linesTotal`, a purchase's `salesTax`, and `priceSubtotal` when
  `priceSubtotalSource` is `'lines'`) are exact sums or quotients of reported amounts in one currency; a quotient
  that does not terminate, or a sum over mixed currencies, is `null`, never rounded or converted. An empty `taxes`
  list is zero in the line's currency; an absent one is `null`. `refunded` is `null` when any refund's status is
  missing or not one eBay documents: an unknown refund could be complete, so `"0.00"` would be a guess.
- **Unavailable**: `null` means eBay did not state it. It is never `0`.

`totalMarketplaceFee` (as `marketplaceFee`) is one aggregate of the fees deducted from the seller's payout; the
Fulfillment API does not itemize it (the Finances API does).

## Errors

Every failure is an `EbayError` (a `ProviderError`) with `kind`, `status`, `operation` (`browse.search`,
`fulfillment.getOrders`, `trading.watchlist`, `oauth.refresh`, ...), `providerCode` (eBay's `errorId`, Trading
`ErrorCode` or OAuth `error`), `retryAfterMs`, and `code` for `consent_required`, `unknown_seller` and
`marketplace_unsupported`. 401 and OAuth `invalid_grant`/`invalid_client` are `unauthorized`; 403 (often a missing
scope) `forbidden`; 404 and Browse 11001 `not_found`; 429 and Trading call-limit errors `rate_limited`; 5xx
`unavailable`; an answer that is not JSON/XML or not the documented shape `invalid_response`. Search and watch-list
rows that fail validation are left out and reported to `onSkipped`; orders and purchases never are.

## Credential safety

Credentials travel only in headers (`Authorization`, and Trading's `X-EBAY-API-IAF-TOKEN`) and in the form body of
the token endpoint; never in a URL. https only, redirects refused. Errors hold no headers, URLs, bodies or causes,
and provider text in them has the client secret, the Basic credential, the last two application tokens, the consent
code of that exchange and, in a user client's errors, that user's tokens removed. Redaction is scoped this way so a
long-lived client serving many users holds a fixed handful of credentials, not every token it has ever seen. Results carry no tokens, except the `EbayUserToken` values whose whole point
is to be stored by the caller. Order buyer data is reduced to the eBay user name and the ship-to country and region;
addresses, emails, phone numbers, tax ids and gift messages are not copied, unless `keepRaw` is on (below).

## Raw answers (`keepRaw`)

`createEbayClient({ ..., keepRaw: true })` also returns eBay's answers as received, beside the normalized results.
Off by default; when off, no `raw` or `rawPages` property exists.

| Result | `raw` |
| --- | --- |
| `searchListings`, `sellerListings` page; `getOrders` / `iterateOrders` page | The whole JSON body |
| Each listing in a page; each order in a page | That record's object from the body |
| `getItem`, `getItemByLegacyId`, `getOrder` | The whole JSON body |
| Each of `getShippingFulfillments` | That fulfillment's object |
| `getWatchlistPage` | The Trading XML text |
| `getWatchlist`, `getPurchases` | `rawPages`: one XML text per page read |

Multi-page REST results (`searchAllListings`, `listOrders`) carry raw on each listing or order. JSON raw is typed
`unknown` and is not validated; parse it yourself.

**Raw order answers contain buyer personal data**: full name, postal address, email, phone number, tax
identifiers and gift messages. Raw Trading answers hold seller and buyer user ids. Store them only where that data
is allowed to be, with matching retention and access control. Raw is the response body only. Request headers,
tokens and credentials are never included, and token endpoint answers never get raw.

## Rate limits

Every request, token exchanges included, takes one token from a `RateBudget` (`@formless63/provider-http`) before it
is sent. The default is 5 burst and 1 per second, private to the client. eBay's limits are per application (and per
user for user calls) per day, so pass one shared budget to every client that uses a keyset. The budget is in
memory; divide it when several processes share a keyset.

## Why provider-http and not an SDK

The code this package was extracted from used a general eBay SDK for transport. It was replaced with
`@formless63/provider-http`, like every other client here:

- The SDK puts its generated types and error classes at the boundary; each had to be wrapped and mapped back.
- Its HTTP layer has no size limit and follows redirects unless configured otherwise, and its OAuth path rethrows
  raw transport errors that carry the request configuration (headers with credentials).
- It keeps token state on a mutable client, so user and application tokens had to be kept on separate instances to
  avoid re-authorizing public calls as a user.
- What is used is small: three OAuth grants (one form POST), five REST GETs and one Trading XML call.

provider-http supplies the timeout, size limit, redirect refusal, sanitized errors and rate budget. The Trading
answer is read with a small private XML reader that refuses DOCTYPE and entity declarations.

## Verification

Nothing here has been run against eBay with credentials. Request shapes, paths, headers and field names follow
eBay's public developer documentation as of December 2026, and the original code's notes on sandbox behaviour.

| Capability | Status |
| --- | --- |
| Consent URL, code exchange, refresh, application token | fixture-tested |
| Browse search, seller listings, getItem, getItemByLegacyId | fixture-tested |
| Sell Fulfillment orders, single order, shipping fulfillments | fixture-tested |
| Trading `GetMyeBayBuying` watch list | fixture-tested |
| Trading `GetMyeBayBuying` won list (purchases) | fixture-tested; the response shape is read from eBay's reference, which documents both a per-line `Transaction` and an `Order` with a `TransactionArray`, and both are accepted |
| Rate budget, timeouts, aborts, size limits, redaction | fixture-tested |
| Anything | live-verified: none |

Known eBay behaviour:

- The eBay sandbox's `GetMyeBayBuying` has been observed answering `Success` with no list containers at all, even
  for a user with watched items. An empty sandbox watch list does not prove the code wrong; only production can.
- Seller listings without `query` or `categoryId` use category `0` as the search anchor. eBay does not document
  this; the original code observed in the sandbox that `0` with a valid seller filter returns the seller's listings
  in every category. Pass a `categoryId` when that matters.
- eBay is replacing seller user names of US users with an immutable user id for some applications
  (`seller.userId`); a listing may have `username: null`.

## Changes from earlier integrations

This package was extracted from an application's eBay integration and reshaped. A caller moving over should know:

| Earlier behaviour | Now |
| --- | --- |
| Orders could be fetched with their shipping fulfillments in one call (`includeFulfillments`) | Dropped: call `getShippingFulfillments(orderId)` for the orders that need it. One request per order, so it stays the caller's choice |
| A per-page callback (`onPage`) on the multi-page search, which could throw to stop it | Dropped: page with `searchListings` and `pageToken` when each page needs handling. Orders have `iterateOrders`, an async iterable of pages |
| The order subtotal fell back to the line costs when eBay omitted it | Kept: `priceSubtotal` falls back to the exact sum of `lineItemCost`, and `priceSubtotalSource` says which was used |
| Purchases carried summed shipping and sales tax, missing amounts counting as `"0.00"`, and a total built from items + shipping + tax when the order had none | Sales tax is summed per checkout (`salesTax`), `null` if any line lacks it. Shipping is the order's `ShippingServiceSelected` cost, or the single line's; per-line shipping is not added up for a combined checkout, as combined shipping can be less than the sum. No total is built: `orderTotal` is eBay's or `null`, `linesTotal` sums the lines' `totalTransactionPrice` |
| Won-item shipping was read from the first of the item's offered shipping options | Read from the transaction's `ShippingServiceSelected.ShippingServiceCost`: the service the buyer chose |
| Won-item `TransactionPrice` was treated as the line total | It is the price of one unit, as eBay documents; `totalTransactionPrice` is the line |
| A purchase bought on its own was keyed `txn:<TransactionID>` | Lines are keyed by `OrderLineItemID`, else `ItemID-TransactionID` (`lineKey`), and such purchases `line:<lineKey>`: every auction win has `TransactionID` 0, so distinct wins were merged. A line with neither id fails the call |
| A missing or unknown refund status counted as a completed refund | `refunded` is `null`; the refund itself keeps `status: null` or `'unrecognized'` and `statusRaw` |
| The token callback was called without waiting for it | `onTokenRefreshed` is awaited; if it rejects, the previous token stays current (see "Tokens are the caller's") |

## Not supported

- **Marketplace Insights** (sold-item search) is a restricted API that eBay grants case by case. This package does
  not call it and does not claim to acquire sold comparables. Browse reports live listings only; `soldQuantity` on
  an item is units sold from that live listing, not market sales history.
- Inventory offers, variations, relisting, shipment writes and fee or payout accounting.

## Seller listing operations

The single-SKU fixed-price client supports the [GraphQL Listing schema](https://developer.ebay.com/develop/api/spec/listing.graphqls). The caller supplies exact price text in the selected marketplace's currency, a stable SKU and a seller-unique 32-character hexadecimal idempotency key. Create expects verified HTTPS image URLs and existing payment, fulfillment and return policy IDs.

| Method | Behavior |
| --- | --- |
| `seller.listings.validateCreate(draft)` | Sends explicit `VALIDATE`. A validated result contains warnings and fee estimates. |
| `seller.listings.create(draft)` | Sends one explicit `EXECUTE`. Only an execution-success variant yields a listing ID. |
| `seller.listings.validateRevision(patch)`, `seller.listings.revise(patch)` | Validates or executes selected title, description, category, condition, images, aspects, or a single SKU’s absolute price and quantity on a known listing ID. Image and aspect arrays replace the full collection. |
| `seller.listings.end({listingId, reason})` | Ends the specified listing once with the supplied reason. |
| `seller.listings.get(listingId)` | Reads a seller-owned listing with identity, marketplace, content, images, policies, lifecycle and item price and quantity. An incomplete or partial result fails. |
| `seller.listings.searchSku(sku, state, nextPage?)` | Reads one exact-SKU page for `active`, `scheduled` or `ended`. Pass its `nextPage` back for the next page. Check all relevant states and inspect the returned identity and effective fields before resolving an uncertain write. |

Validation, creation, revision and ending need `sell.listing`. Reads accept `sell.listing.read` or `sell.listing`. Tokens refresh before a call when needed. Only reads can repeat after an HTTP 401. A timeout, interrupted reply, top-level GraphQL error, unexpected identity or unexpected result type can leave a write's outcome unknown. Persist the intent before sending. Reconcile by ID or SKU before an explicit retry. An empty search page alone cannot prove that a write failed. These operations have fixture and published-schema coverage. Seller Hub interoperability and seller-specific Sandbox availability require separate qualification. [Listing creation guide](https://developer.ebay.com/develop/guides/sell/listing-creation)

### Listing metadata, policies and images

- `client.listingMetadata.defaultTree()`, `.category(treeId, categoryId)`, `.suggestions(treeId, query)`, `.aspects(treeId, categoryId)` and `.conditions(categoryId)` use an application token. Use the tree version when caching category facts. Conditions cover the ordinary marketplace catalog. Restricted seller-specific eligibility requires separate evidence.
- `seller.businessPolicies('payment' | 'fulfillment' | 'return')` returns IDs, names and category types for the client marketplace. An incomplete result fails. The token needs `sell.account.readonly` or `sell.account`.
- `seller.uploadImage({bytes, type})` sends one multipart file, validates EPS's Location and returns its ID, HTTPS URL and available expiration and size-variant URL. `seller.getImage(id)` reads the same metadata. Media needs `sell.inventory`. This client accepts JPEG, PNG, WebP and HEIC up to 12 MiB. When injecting a custom fetch for testing, supply `imageFetch` as well to upload bytes. Each upload gets its own FormData.
- GraphQL and EPS use eBay's service-specific hosts for the configured environment. The shared rate budget, deadlines, redirect refusal and response size limit apply across hosts. [GraphQL request guide](https://developer.ebay.com/develop/guides/sell/using-ebay-graphql-apis) · [Media API](https://developer.ebay.com/develop/api/sell/media_api) · [Account API](https://developer.ebay.com/develop/api/sell/account_api_v1)

**Inventory API listings and Seller Hub.** eBay's Inventory API overview states that listings created with the
Inventory API cannot currently be edited in Seller Hub or other listing tools; revisions must go through the
Inventory API. The Trading API cannot revise or relist them either, and listings created elsewhere are not visible
to the Inventory API until migrated with `bulkMigrateListing`. A seller who wants to keep editing by hand in Seller
Hub should not have listings created through the Inventory API; pick one path per listing and record it. See the
[Inventory API overview](https://developer.ebay.com/api-docs/sell/inventory/static/overview.html) and the
[listing management guide](https://developer.ebay.com/develop/guides/sell/listing-management).

### Qualify a reserved Sandbox seller

Run from the source checkout with Bun. The default invocation prints `skipped` before opening a credential file. Current evidence covers fixtures and eBay’s published schema. The Sandbox GraphQL host follows the general endpoint convention. Support for these operations on a particular Sandbox account and editability in Seller Hub still require observation.

1. Reserve a dedicated US Sandbox seller, a unique synthetic SKU beginning with `QUAL-`, Sandbox policies, and an HTTPS image you have permission to use. Obtain that seller’s fresh authorization-code token with `https://api.ebay.com/oauth/api_scope/sell.listing` using the Sandbox keyset. The same scope covers lookup and validation. Use a private directory (mode 700) outside the checkout. Create an owner-only JSON file (mode 600) there with `environment: "sandbox"`, `reservedTestSeller: true`, `clientId`, `clientSecret`, `token`, and `draft`. Token fields are `accessToken`, `accessTokenExpiresAt` (ISO timestamp), `refreshToken`, `refreshTokenExpiresAt` (ISO timestamp or null), and `scopes` (full URI array). Provide at least five minutes of access-token validity. The runner allows only the Sandbox GraphQL endpoint, including during authentication errors.
2. Supply the complete `EbayListingCreateInput` draft: a permanent 32-character lowercase hex `idempotencyKey`, `sku`, `title`, `description`, numeric-string `categoryId` and `conditionId`, `aspects` as name/values pairs, `imageUrls`, positive integer `quantity`, decimal-string `price`, `location` with country and postalCode, and `policyIds` with payment, fulfillment and return IDs. Reserve one file, directory, key and SKU for the entire lifecycle. Keep all claim files there after the run.
3. Point the runner at that file. Validate searches active, scheduled and ended listings for the reserved SKU and submits the draft in VALIDATE mode. Create repeats these preconditions, records a durable exclusive claim and executes once. Use write commands only during an explicitly authorized Sandbox qualification.

```sh
export EBAY_LISTING_SANDBOX_FILE=/path/to/private/qualification.json
export EBAY_LISTING_SANDBOX=1
runner=packages/ebay-client/test/sandbox-qualification.ts
bun "$runner" validate
EBAY_LISTING_SANDBOX_WRITE=1 bun "$runner" create
bun "$runner" observe
```

4. In that test seller’s Sandbox Seller Hub, locate the reserved SKU. Verify it is editable, save a harmless synthetic title edit and confirm it persists after reopening. The operator can inspect the listing by its ID in the private `.id` file. Record the observed capabilities and statuses only. To end the exact acknowledged listing and confirm its final state, run:

```sh
EBAY_LISTING_SANDBOX_WRITE=1 bun "$runner" end
bun "$runner" observe
```

A lost reply leaves its claim in place. Use `observe` and inspect Seller Hub. An empty or ambiguous search is inconclusive. A unique SKU candidate without an acknowledged create ID requires manual reconciliation with the draft and private seller account before manual cleanup. Keep the claims and original key intact. The runner never repeats a claimed write. Output contains fixed status messages only.
