# @formless63/product-extract

Turn a storefront page's HTML, or catalog JSON you already fetched, into normalized products,
variants and offers. Exact decimal amounts, a currency on every amount, stated stock counts
only, and a record of where each value came from.

It never fetches anything and never runs page scripts. Get the HTML however you like (`fetch`,
a headless browser, a crawler, a file) and pass it in.

```ts
import { extractProducts, toObservations } from '@formless63/product-extract';

const html = await (await fetch(url)).text();
const page = extractProducts({ url, html }, { observedAt: new Date().toISOString() });

page.platform; // { id: 'shopify', confidence: 0.9, evidence: ['assets from the Shopify CDN', …] }
page.pageType; // 'product' | 'category' | 'search' | 'cart' | … | 'unknown'
page.products[0].variants[0].offers[0];
// { price: { amount: '24.00', currency: 'USD' }, regularPrice: { amount: '30.00', currency: 'USD' },
//   onSale: true, availability: 'in_stock', stockQuantity: null, methods: ['json-ld', 'embedded-json'], … }
page.products[0].conflicts; // fields where sources disagreed, with every value and its source
page.diagnostics; // what was repaired, refused, truncated or ambiguous

toObservations(page); // one row per offer, ready to store
```

Catalog JSON the caller already has:

```ts
import { extractCatalog } from '@formless63/product-extract';

const result = extractCatalog(
  { format: 'woocommerce-store-api', data: await response.text(), url: endpoint },
  { observedAt },
);
```

| Format | Payload | Amounts |
| --- | --- | --- |
| `shopify-products-json` | `/products.json` (`{ products }`) or `/products/<handle>.json` (`{ product }`) | decimal strings; no currency, pass `currency` |
| `shopify-product-js` | Ajax `/products/<handle>.js` | integer cents (×100 for every currency) |
| `woocommerce-store-api` | `/wp-json/wc/store/v1/products`, a list or one product | minor units with `currency_minor_unit` |
| `schema-org` | any schema.org JSON-LD document | as written |

Pass `data` as text when you can: numbers then keep every digit. Parsed values are accepted too;
their numbers are read through JavaScript's shortest round-trip form.

A store that prints only `$` (or `¥`, `kr`) does not say which currency it means, so those
amounts have no currency. Tell the extractor when you know it:

```ts
const page = extractProducts({ url, html }, { currency: 'CAD' });
page.products[0].offers[0].price; // { amount: '24.00', currency: 'CAD' }
```

The `currency` option applies only to amounts whose source stated no currency. An amount whose
source stated something that is not a currency code (`"US$"`, `"abc"`) keeps `currency: null`
and gets an `invalid_currency` diagnostic; the option never overrides what the page said.

## What it reads

Every page, in this order of trust. When two sources disagree about the same product, the more
trusted one wins and the disagreement is kept in `conflicts`.

1. **Catalog records** (`extractCatalog` only).
2. **JSON-LD**: every `application/ld+json` block; `@graph`s; `@id` references; Product,
   ProductGroup (`hasVariant`, `variesBy`, and variants pointing back with `isVariantOf` or
   `inProductGroupWithID`); Offer, AggregateOffer and nested offers; `priceSpecification`
   (`ListPrice`, `StrikethroughPrice` and similar as the regular price, `SalePrice`,
   `valueAddedTaxIncluded`); `inventoryLevel`; GTIN-8/12/13/14, SKU, MPN, ISBN; brand,
   manufacturer, category; images (with `license` when stated); weight and dimensions;
   `additionalProperty`; a `BreadcrumbList` as the category of the page's one product when it
   names none. Keys are matched case-insensitively (`Offers`).
3. **Embedded storefront JSON**, by platform adapter.
4. **Microdata** (`itemscope`/`itemprop`), read through the same schema.org rules.
5. **Platform markup**, by platform adapter.
6. **Open Graph** and `product:` meta tags, when the page declares `og:type` product or a price.
7. **Your selectors** (`selectors` option), to fill gaps on pages without structured data.

Several offers that each name their own SKU or variant URL become variants. Several products on a
page stay separate: page-level data (Open Graph, a product form, selectors) joins a structured
product only when they share an id, SKU, GTIN or URL, the same title (or the page title begins
with it), or when there is exactly one product. Otherwise it stays separate and a diagnostic says
so. Two records whose SKUs or GTINs differ are never merged. GTINs are compared as 14 digits
(`012345678905` and `0012345678905` are one product). The page's own URL (or `#`, which resolves
to it) is not an identity: listings often give it to every item.

## Platform adapters

Detection looks for each platform's markers (asset hosts matched on label boundaries, globals,
meta tags, body classes) and needs a confidence of 0.4. Force one with `platform: 'opencart'`
or turn detection off with `platform: false`. Checked against the platforms' own documentation
and source in December 2026; "experimental" means the behaviour is not documented upstream and
was built from observed conventions.

| Adapter | Verified | Experimental |
| --- | --- | --- |
| Any storefront (no adapter) | schema.org Product, ProductGroup, Offer, priceSpecification, ItemAvailability; microdata; Open Graph | URL-only page classification |
| `shopify` | JSON-LD from the `structured_data` Liquid filter (offers with `?variant=` URLs); Liquid product amounts are ×100 even for currencies without subunits; Ajax `.js` fields (`options`, `option1-3`, per-variant `available`, `sku`, `barcode`); `published_at` / `updated_at` kept as `source.*` facts | Theme product JSON (`data-product-json`, `ProductJson-*`, variant-picker JSON in a script labelled as variant data) and the analytics `meta` global; `/products.json` (not documented by Shopify); `inventory_quantity` (read only when present); ×100 for three-decimal currencies (KWD, BHD …) is assumed, not verified; breadcrumb links as the category when there is no `product_type`; collection cards that print "N in stock" (`.product-item#product-<id>` with one `input[name=id]` variant id; the count joins only on those ids) |
| `woocommerce` | Core JSON-LD (Offer or AggregateOffer, `priceSpecification` with `ListPrice`/`SalePrice` and `valueAddedTaxIncluded`); `data-product_variations` keys, and `false` above the variation threshold (variations then load by AJAX and are not read); Store API amounts in minor units | Price, stock and gallery markup of the default templates (themes vary; variation amounts take the currency the price markup states); the brand in `.product_meta` (a span labelled "Brand:"); the Store API's `low_stock_remaining` and `variations` shapes |
| `bigcommerce` | Cornerstone `data-product-price-with-tax` / `-without-tax`, non-sale and RRP prices, `data-product-sku`, `-upc`, `-stock` (read inside `.productView` only); the description tab; Cornerstone JSON-LD | The platform-injected `BCData` global (its `instock` is ignored: it is unreliable for products with variants) |
| `opencart` | Default theme of 3.0.4.0 and 4.0.2.x/4.1: price and old price, "Ex Tax" line, "Product Code", "Brand", "Availability" (a number there is the stated stock), `product_id`, thumbnails | Only the English labels are read; other languages and custom themes rely on structured data or selectors |
| `wix` | Wix generates Product structured data for store product pages | Its embedded app state is undocumented and not read |
| `squarespace` | Squarespace generates Product structured data for product pages (JSON-LD or microdata are both read); 7.1 product URLs `/<store>/p/<slug>` | 7.0 product URLs, `/shop/<slug>` only; `?format=json` is not an official API and is not supported |

### Your own adapter

```ts
import { createPlatformRegistry, extractProducts, type PlatformAdapter } from '@formless63/product-extract';

const exampleCart: PlatformAdapter = {
  id: 'example-cart',
  name: 'Example Cart',
  detect: (page) => (page.meta('generator').some((g) => g.startsWith('ExampleCart')) ? { confidence: 0.9, evidence: ['generator meta'] } : null),
  classifyUrl: (url) => (url.pathname.startsWith('/item/') ? 'product' : null),
  extract(page, ctx) {
    const item = ctx.parseJsonAfter(page.scripts().map((s) => s.rawText()).join('\n'), 'window.__ITEM__ =', 'item');
    // …return ProductCandidate objects: { method, locator, scope: 'page' | 'item', title, offers, variants, … }
    return [];
  },
};

extractProducts({ url, html }, { registry: createPlatformRegistry([exampleCart]) });
```

`page` is read-only (`all`, `first`, `meta`, `scripts`, `comments`; elements give `attr`, `text`,
`rawText`, `all`, `first`, `closest`). `ctx` has the helpers adapters need and nothing that does
I/O: `parseJson` and `parseJsonAfter` (bounded; numbers keep their source text as `JsonNumber`),
`amount` (exact decimal from a number or "$1,299.00"; pass the currency when known so "1.234"
reads right), `minorUnits`, `currency`, `availability`,
`quantity`, `resolveUrl`, `schemaProduct`, `diagnostic`. Candidates are validated like any other
source: invalid amounts, currencies, URLs and counts are dropped with a diagnostic. An adapter
that throws is skipped with an `adapter_failed` diagnostic; so is any built-in reader (JSON-LD,
microdata, Open Graph, selectors), and the others still run. Give stated currency text to the
offer as written and let the merge validate it. `facts: [{ field, value }]` on a candidate keeps
source facts with no field of their own (they appear in `Product.facts` as `source.<field>`). An adapter with a built-in id
replaces the built-in one; `{ includeDefaults: false }` uses only yours.

`classifyUrl(url, platform?)` classifies a URL without any HTML, for deciding what to fetch.
`detectPlatform({ url, html })` only detects.

## Correctness rules

- **Money is exact.** Amounts are decimal strings as stated (`"12.50"` stays `"12.50"`). JSON
  is parsed by this package so numbers never pass through a float. Negative amounts are refused.
  Comparisons and exponents are handled by `@formless63/exact-decimal`.
- **Currencies are never guessed.** An amount keeps the currency its own source stated: an ISO
  4217 code the runtime knows (`Intl.supportedValuesOf('currency')`), or a symbol that names one
  currency (`€`, `£`, `₹` …). `$`, `¥` and `kr` give null, and so do three capital letters that
  are not a known code. A `priceSpecification` keeps its own `priceCurrency`. The `currency`
  option sets one only for amounts whose source stated none.
- **Display amounts follow the currency's minor digits.** "KWD 12.345" is 12.345; "$1,299" is
  1299. "1,299" or "1.299" with no currency at all is ambiguous and gives null, unless the
  `currency` or `decimalSeparator` option decides it.
- **Prices stay with their offer, variant and currency.** Offers in different currencies are
  never merged.
- **Tax** is reported only when stated: `taxIncluded`, `priceIncludingTax`, `priceExcludingTax`.
  `taxIncluded` describes `price`, so it is set only from a specification of that same amount;
  a specification of another amount fills `priceIncludingTax` or `priceExcludingTax` only.
- **Stock counts are only what the source states** (`inventoryLevel`, "12 in stock", a theme's
  stock field). Availability never becomes a count, and a count of null means "not stated".
- **Availability is what the page said**, not an event. A change to `out_of_stock` or `sold_out`
  does not mean anything was sold.
- **Images are only URLs.** Finding one grants no right to reuse it; `license` is the source's own
  license URL when it states one.
- **GTINs** keep the stated digits; UPC, EAN and ISBN are derived only when the check digit is
  valid, and a bad check digit is reported.
- **URLs** are resolved against the page and must be http or https without credentials;
  fragments and tracking parameters (`utm_*`, `gclid`, `fbclid` …) are removed. A canonical URL
  on another host (other than a `www.` difference), another port, or downgraded from https to
  http is ignored.
- **Hosts are not filtered.** URLs naming `localhost`, loopback or private addresses are returned
  as written: they are only data here. If you fetch URLs from a result, check the host first
  (for example with `isPrivateHost` from `@formless63/provider-http`).
- **Strings from JSON are well-formed.** Unpaired surrogates become U+FFFD (with a
  `json_repaired` diagnostic). In the lenient reading of page JSON, `\'` is read as an
  apostrophe (`json_repaired`); a string with another escape JSON does not define (`\x41`,
  `\0`) is read as null with a `malformed_json` diagnostic.

## Limits

All input is untrusted. HTML over the limit is refused; other limits truncate and add a
`limit_reached` diagnostic. Pass `limits` to change any of them.

A page whose elements nest deeper than `maxDomDepth` is not read: one streaming pass of the same
parser counts open elements, stops at the first element too deep, and no tree is built; the
result has no products and a `limit_reached` diagnostic. Within that limit, parsing and
selector matching cost at most the input length times `maxDomDepth` (an end tag is matched
against the open elements); text walks are iterative and stop at the text limits, and
microdata scopes are resolved in one walk of the tree.

| Limit | Default |
| --- | --- |
| `maxHtmlLength` | 5,000,000 characters |
| `maxDomDepth` (a page nested deeper is not read) | 512 |
| `maxJsonLength` (one JSON-LD block, embedded blob or catalog payload) | 2,000,000 characters |
| `maxJsonDepth` / `maxJsonNodes` | 64 / 200,000 |
| `maxJsonLdBlocks` | 64 |
| `maxProducts` (also bounds records read before merging, to twice this) | 100 |
| `maxVariants` / `maxOffers` / `maxImages` / `maxAttributes` | 250 / 50 / 50 / 100 |
| `maxFacts` per product / `maxDiagnostics` | 400 / 100 |
| `maxTextLength` / `maxDescriptionLength` | 1,000 / 20,000 characters |

## Errors

`ProductExtractError` with `kind`: `invalid_input` (a page URL that is not absolute http(s), a bad
limit, an unknown adapter id or currency code), `too_large`, `unsupported_format`. Messages never
contain page content. Problems inside the page are `diagnostics`, never exceptions.

## Limitations

- HTML is parsed with htmlparser2, which is fast and forgiving but not a full HTML5 tree builder;
  it does not run scripts, so content rendered by JavaScript is not there unless you pass the
  rendered HTML.
- RDFa is not read.
- Text and descriptions are plain text; markup is removed, not sanitized for display.
- Comparing observations over time, price statistics and margins belong elsewhere: this package
  only reports what a source stated.
