export { extractProducts, detectPlatform, classifyUrl, type PageInput, type ExtractOptions } from './extract.ts';
export { extractCatalog, type CatalogFormat, type CatalogInput, type CatalogOptions } from './catalog.ts';
export { toObservations } from './observations.ts';
export { createPlatformRegistry, defaultPlatformAdapters, type PlatformRegistry, type RegistryOptions } from './registry.ts';
export { shopifyAdapter } from './platforms/shopify.ts';
export { wooCommerceAdapter } from './platforms/woocommerce.ts';
export { bigCommerceAdapter } from './platforms/bigcommerce.ts';
export { openCartAdapter } from './platforms/opencart.ts';
export { wixAdapter, squarespaceAdapter } from './platforms/hosted.ts';
export { hostMatches } from './url.ts';
export { defaultLimits, type Limits } from './limits.ts';
export { ProductExtractError, type ProductExtractErrorKind } from './errors.ts';
export { JsonNumber, type JsonValue, type JsonObject } from './json.ts';
export type { SelectorRule, SelectorRules } from './selectors.ts';
export type { Page, PageElement } from './dom.ts';
export type {
  AdapterContext,
  CandidateAttribute,
  CandidateIdentifiers,
  CandidateImage,
  CandidateMeasurement,
  CandidateMeasurements,
  CandidateOffer,
  CandidateVariant,
  PlatformAdapter,
  PlatformSignal,
  ProductCandidate,
} from './candidate.ts';
export type * from './types.ts';
