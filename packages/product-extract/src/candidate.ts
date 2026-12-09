import type { Page } from './dom.ts';
import type { JsonValue } from './json.ts';
import type { Limits } from './limits.ts';
import type { Availability, DiagnosticCode, ExtractionMethod, Money, OptionAxis, OptionValue, PageType } from './types.ts';

/**
 * What an extractor or adapter reports before normalization. Every field is optional; the
 * core validates amounts, currencies, URLs and identifiers, applies limits, and merges
 * candidates that describe the same product.
 */
type Opt<T> = T | null | undefined;

export interface CandidateIdentifiers {
  sku?: Opt<string>;
  mpn?: Opt<string>;
  gtin?: Opt<string>;
  upc?: Opt<string>;
  ean?: Opt<string>;
  isbn?: Opt<string>;
  /** Storefront-scoped ids, e.g. `{ shopifyVariantId: "42" }`. */
  platform?: Opt<Record<string, string>>;
}

export interface CandidateImage {
  url: string;
  alt?: Opt<string>;
  license?: Opt<string>;
}

export interface CandidateMeasurement {
  value: string;
  unit?: Opt<string>;
}

export interface CandidateMeasurements {
  weight?: Opt<CandidateMeasurement>;
  width?: Opt<CandidateMeasurement>;
  height?: Opt<CandidateMeasurement>;
  depth?: Opt<CandidateMeasurement>;
}

export interface CandidateAttribute {
  name: string;
  value: string;
  unit?: Opt<string>;
}

export interface CandidateOffer {
  price?: Opt<Money>;
  regularPrice?: Opt<Money>;
  onSale?: Opt<boolean>;
  taxIncluded?: Opt<boolean>;
  priceIncludingTax?: Opt<Money>;
  priceExcludingTax?: Opt<Money>;
  lowPrice?: Opt<Money>;
  highPrice?: Opt<Money>;
  availability?: Opt<Availability>;
  availabilityText?: Opt<string>;
  /** Only a count the source states. Never derive one from availability. */
  stockQuantity?: Opt<number>;
  url?: Opt<string>;
  seller?: Opt<string>;
  condition?: Opt<string>;
  validUntil?: Opt<string>;
  /** Identifiers stated on the offer itself (schema.org allows sku/gtin on Offer). */
  identifiers?: Opt<CandidateIdentifiers>;
}

export interface CandidateVariant {
  /** The storefront's variant id, when it has one. */
  id?: Opt<string>;
  title?: Opt<string>;
  url?: Opt<string>;
  options?: Opt<OptionValue[]>;
  identifiers?: Opt<CandidateIdentifiers>;
  offers?: Opt<CandidateOffer[]>;
  images?: Opt<CandidateImage[]>;
  attributes?: Opt<CandidateAttribute[]>;
  measurements?: Opt<CandidateMeasurements>;
}

export interface ProductCandidate {
  method: ExtractionMethod;
  /** Where in the source, e.g. `json-ld[0]/@graph[2]` or `form.variations_form`. */
  locator: string;
  /**
   * `page`: describes the page's main product (Open Graph, a product form, a selector rule);
   * merged into the matching structured candidate. `item`: one of possibly several products.
   */
  scope: 'page' | 'item';
  /** A source-scoped id (`@id`, a platform product id) used to recognize the same product. */
  id?: Opt<string>;
  title?: Opt<string>;
  description?: Opt<string>;
  brand?: Opt<string>;
  manufacturer?: Opt<string>;
  category?: Opt<string[]>;
  url?: Opt<string>;
  identifiers?: Opt<CandidateIdentifiers>;
  images?: Opt<CandidateImage[]>;
  optionAxes?: Opt<OptionAxis[]>;
  attributes?: Opt<CandidateAttribute[]>;
  measurements?: Opt<CandidateMeasurements>;
  variants?: Opt<CandidateVariant[]>;
  offers?: Opt<CandidateOffer[]>;
  /**
   * Other facts the source states that have no field of their own, such as a platform's
   * `published_at`. Kept in `Product.facts` for provenance; never merged or compared.
   */
  facts?: Opt<{ field: string; value: string }[]>;
}

/** Helpers and limits handed to adapters. None of them performs I/O. */
export interface AdapterContext {
  readonly limits: Readonly<Limits>;
  /** Bounded, lenient JSON parse; numbers keep their source text. Null (with a diagnostic) on failure. */
  parseJson(text: string, locator: string): JsonValue | null;
  /** Finds `marker` in script text and parses the balanced object or array after it. */
  parseJsonAfter(text: string, marker: string | RegExp, locator: string): JsonValue | null;
  /**
   * An exact amount from a JSON number, a numeric string or display text such as "$1,299.00".
   * `currency` (when known) decides display text like "1.234": three decimals for KWD, grouping
   * for USD. Display text whose separator stays ambiguous gives null.
   */
  amount(value: JsonValue | undefined, currency?: string | null): string | null;
  /** An exact amount from integer minor units, e.g. ("1250", 2) → "12.50". */
  minorUnits(value: JsonValue | undefined, digits: number): string | null;
  /**
   * A known ISO 4217 code from a code or an unambiguous symbol in text; null otherwise. Leave
   * currency text unvalidated in candidates: the merge validates it and reports what it refuses.
   */
  currency(value: string | null | undefined): string | null;
  availability(value: string | null | undefined): Availability;
  /** A stock count stated in text ("12 in stock", "7"); null otherwise. */
  quantity(value: string | null | undefined): number | null;
  /** Absolute http(s) URL resolved against the page, or null (with a diagnostic). */
  resolveUrl(href: string | null | undefined, locator: string): string | null;
  /** Converts a schema.org Product or ProductGroup object into candidates. */
  schemaProduct(node: JsonValue, method: ExtractionMethod, locator: string): ProductCandidate[];
  diagnostic(code: DiagnosticCode, message: string, locator?: string | null): void;
}

export interface PlatformSignal {
  /** 0 to 1. */
  confidence: number;
  evidence: string[];
}

/**
 * A storefront platform. `detect` looks for the platform's markers; `extract` adds what the
 * platform exposes beyond schema.org data (embedded JSON, theme markup). JSON-LD, microdata and
 * Open Graph are read for every page whatever the platform.
 */
export interface PlatformAdapter {
  readonly id: string;
  readonly name: string;
  detect(page: Page): PlatformSignal | null;
  /** Page type from the URL alone, or null to defer to generic rules. */
  classifyUrl?(url: URL): PageType | null;
  /** Page type from the page, or null to defer to generic rules. */
  classifyPage?(page: Page): PageType | null;
  extract?(page: Page, context: AdapterContext): ProductCandidate[];
}
