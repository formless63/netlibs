/**
 * Normalized contracts. `null` always means "the source did not state it".
 * Amounts are exact decimal strings ("12.50"), never floats.
 */

/** How a value was found. Listed from most to least trusted when values disagree. */
export type ExtractionMethod =
  | 'catalog-record'
  | 'json-ld'
  | 'embedded-json'
  | 'microdata'
  | 'platform-html'
  | 'open-graph'
  | 'selector';

/**
 * What the source said about availability. These mirror schema.org `ItemAvailability`.
 * `unknown` means nothing was stated or the statement was not recognized. A change from
 * `in_stock` to `out_of_stock` or `sold_out` says nothing about whether anything was sold.
 */
export type Availability =
  | 'in_stock'
  | 'limited'
  | 'out_of_stock'
  | 'sold_out'
  | 'preorder'
  | 'presale'
  | 'backorder'
  | 'made_to_order'
  | 'discontinued'
  | 'reserved'
  | 'online_only'
  | 'in_store_only'
  | 'unknown';

export type PageType = 'product' | 'category' | 'search' | 'cart' | 'checkout' | 'account' | 'article' | 'home' | 'other' | 'unknown';

/** An exact amount and the currency the source stated for it (ISO 4217, upper case). */
export interface Money {
  amount: string;
  currency: string | null;
}

/** A dimension or weight as stated: `value` is an exact decimal, `unit` the source's unit code or text. */
export interface Measurement {
  value: string;
  unit: string | null;
}

export interface Measurements {
  weight: Measurement | null;
  width: Measurement | null;
  height: Measurement | null;
  depth: Measurement | null;
}

/**
 * Product codes. `gtin` holds the digits as stated. `upc`, `ean` and `isbn` are filled from a
 * GTIN only when its check digit is valid (a 12-digit GTIN is a UPC-A, a 13-digit one an EAN-13,
 * and an EAN-13 starting 978 or 979 an ISBN-13), or when the source names them directly.
 * `platform` holds storefront-scoped ids such as `{ shopifyProductId: "123" }`.
 */
export interface Identifiers {
  sku: string | null;
  mpn: string | null;
  gtin: string | null;
  upc: string | null;
  ean: string | null;
  isbn: string | null;
  platform: Record<string, string>;
}

/**
 * An image URL found in the source. Finding an image says nothing about the right to reuse it:
 * `license` is only the license URL the source itself stated, and is usually null.
 */
export interface ProductImage {
  url: string;
  alt: string | null;
  /** 0-based order in which the source listed the images. */
  position: number;
  license: string | null;
  method: ExtractionMethod;
}

export interface OptionAxis {
  name: string;
  values: string[];
}

export interface OptionValue {
  name: string;
  value: string;
}

export interface Attribute {
  name: string;
  value: string;
  unit: string | null;
}

/** One price offer. Each amount keeps its own currency. */
export interface Offer {
  /** The price the source presents as the price to pay now. */
  price: Money | null;
  /** The regular, list or "was" price, when the source states one separately. */
  regularPrice: Money | null;
  /** True when the source marks a sale or states a regular price above `price`; null when it says nothing. */
  onSale: boolean | null;
  /** Whether `price` includes tax, when the source says so. */
  taxIncluded: boolean | null;
  priceIncludingTax: Money | null;
  priceExcludingTax: Money | null;
  /** A price range (schema.org `AggregateOffer`), when the source gives one instead of a single price. */
  lowPrice: Money | null;
  highPrice: Money | null;
  availability: Availability;
  /** The availability text or URL exactly as stated. */
  availabilityText: string | null;
  /** A count the source states explicitly. Never derived from availability. */
  stockQuantity: number | null;
  url: string | null;
  seller: string | null;
  condition: string | null;
  validUntil: string | null;
  methods: ExtractionMethod[];
}

export interface Variant {
  /** Stable within one result: built from the platform id, SKU, GTIN or URL. */
  key: string;
  title: string | null;
  url: string | null;
  options: OptionValue[];
  identifiers: Identifiers;
  offers: Offer[];
  images: ProductImage[];
  attributes: Attribute[];
  measurements: Measurements;
  methods: ExtractionMethod[];
}

/** Where a candidate came from: `locator` points into the source, e.g. `json-ld[1]/@graph[2]`. */
export interface SourceRef {
  method: ExtractionMethod;
  adapter: string | null;
  locator: string;
}

/** One value as one source stated it. */
export interface SourceFact extends SourceRef {
  field: string;
  value: string;
}

/** A field on which sources for the same product disagreed. `chosen` came from the most trusted method. */
export interface Conflict {
  field: string;
  chosen: string;
  values: SourceFact[];
}

export interface Product {
  /** Stable within one result: built from the source id, platform id, SKU, GTIN or URL. */
  key: string;
  title: string | null;
  description: string | null;
  brand: string | null;
  manufacturer: string | null;
  /** Category path, broadest first. */
  category: string[];
  url: string | null;
  identifiers: Identifiers;
  images: ProductImage[];
  optionAxes: OptionAxis[];
  attributes: Attribute[];
  measurements: Measurements;
  variants: Variant[];
  /** Offers that belong to the product as a whole rather than to one variant. */
  offers: Offer[];
  methods: ExtractionMethod[];
  sources: SourceRef[];
  facts: SourceFact[];
  conflicts: Conflict[];
}

export type DiagnosticCode =
  | 'malformed_json'
  | 'json_repaired'
  | 'limit_reached'
  | 'invalid_url'
  | 'unsupported_url_scheme'
  | 'cross_host_url'
  | 'invalid_amount'
  | 'invalid_currency'
  | 'invalid_gtin'
  | 'invalid_quantity'
  | 'ambiguous_candidate'
  | 'ambiguous_variant'
  | 'adapter_failed'
  | 'unrecognized_record';

/** Something skipped, repaired or truncated. Messages never include page content beyond short values. */
export interface Diagnostic {
  code: DiagnosticCode;
  message: string;
  locator: string | null;
}

export interface PlatformMatch {
  id: string;
  /** 0 to 1: how strongly the page's markers point at the platform. */
  confidence: number;
  evidence: string[];
}

/** The result of extracting one page: an observation of what the page stated. */
export interface PageExtraction {
  url: string;
  /** The page's canonical URL, when stated on the same site. */
  canonicalUrl: string | null;
  /** As passed by the caller; this package never reads a clock. */
  observedAt: string | null;
  platform: PlatformMatch | null;
  pageType: PageType;
  products: Product[];
  diagnostics: Diagnostic[];
}

/** The result of normalizing supplied catalog records. */
export interface CatalogExtraction {
  url: string;
  observedAt: string | null;
  format: string;
  products: Product[];
  diagnostics: Diagnostic[];
}

/** One row per offer: what one source stated about one product or variant at one time. */
export interface ProductObservation {
  productKey: string;
  variantKey: string | null;
  title: string | null;
  url: string | null;
  sku: string | null;
  gtin: string | null;
  price: Money | null;
  regularPrice: Money | null;
  onSale: boolean | null;
  taxIncluded: boolean | null;
  availability: Availability;
  stockQuantity: number | null;
  observedAt: string | null;
  methods: ExtractionMethod[];
}
