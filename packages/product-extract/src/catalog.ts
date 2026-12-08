/** Catalog payloads the caller already fetched (storefront JSON endpoints, schema.org documents). */
import type { AdapterContext, CandidateOffer, ProductCandidate } from './candidate.ts';
import { createContext, Diagnostics } from './context.ts';
import { currencyCode } from './decimal.ts';
import { ProductExtractError } from './errors.ts';
import { asList, field, fromJs, isObject, parseJson, text, type JsonObject, type JsonValue } from './json.ts';
import { schemaCandidates } from './jsonld.ts';
import { resolveLimits, type Limits } from './limits.ts';
import { buildProducts } from './merge.ts';
import { shopifyProduct } from './platforms/shopify.ts';
import type { CatalogExtraction } from './types.ts';
import { resolveUrl } from './url.ts';
import { stripTags } from './values.ts';

/**
 * - `shopify-products-json`: a storefront's `/products.json` (`{ products: [...] }`) or
 *   `/products/<handle>.json` (`{ product: {...} }`); amounts are decimal strings.
 * - `shopify-product-js`: the Ajax API's `/products/<handle>.js`; amounts are integer cents.
 * - `woocommerce-store-api`: `/wp-json/wc/store/v1/products` (a list) or one product; amounts are
 *   strings in minor units with `currency_minor_unit`.
 * - `schema-org`: a schema.org JSON-LD document (Product, ProductGroup, `@graph`, ItemList).
 */
export type CatalogFormat = 'shopify-products-json' | 'shopify-product-js' | 'woocommerce-store-api' | 'schema-org';

const FORMATS: readonly CatalogFormat[] = ['shopify-products-json', 'shopify-product-js', 'woocommerce-store-api', 'schema-org'];

export interface CatalogInput {
  format: CatalogFormat;
  /** The payload as text (preferred: amounts keep every digit) or as an already parsed value. */
  data: string | unknown;
  /** Where the payload came from: the base for relative URLs and Shopify product URLs. */
  url: string;
}

export interface CatalogOptions {
  /** ISO 4217 code for amounts the payload states without a currency (Shopify's JSON never states one). */
  currency?: string | undefined;
  observedAt?: string | undefined;
  limits?: Partial<Limits> | undefined;
}

function wooProduct(p: JsonObject, ctx: AdapterContext, i: number): ProductCandidate {
  const prices = field(p, 'prices');
  const pr = isObject(prices) ? prices : (Object.create(null) as JsonObject);
  const digitsText = text(field(pr, 'currency_minor_unit'));
  const digits = digitsText !== null && /^\d$/.test(digitsText) ? Number(digitsText) : null;
  const currency = text(field(pr, 'currency_code'));
  const money = (v: JsonValue | undefined) => {
    if (digits === null) return null;
    const amount = ctx.minorUnits(v, digits);
    return amount === null ? null : { amount, currency };
  };
  if (digits === null && isObject(prices)) ctx.diagnostic('invalid_amount', 'prices without currency_minor_unit were not read', `products[${i}]`);
  const range = field(pr, 'price_range');
  const inStock = field(p, 'is_in_stock');
  const backorder = field(p, 'is_on_backorder');
  const low = text(field(p, 'low_stock_remaining'));
  const price = money(field(pr, 'price'));
  const regular = money(field(pr, 'regular_price'));
  const offer: CandidateOffer = {
    price,
    regularPrice: regular,
    lowPrice: isObject(range) ? money(field(range, 'min_amount')) : null,
    highPrice: isObject(range) ? money(field(range, 'max_amount')) : null,
    availability: backorder === true ? 'backorder' : inStock === true ? 'in_stock' : inStock === false ? 'out_of_stock' : null,
    // Stated only when stock is low; null otherwise, which says nothing about the count.
    stockQuantity: low !== null && /^\d+$/.test(low) ? Number(low) : null,
    url: text(field(p, 'permalink')),
  };
  const id = text(field(p, 'id'));
  const description = text(field(p, 'description')) ?? text(field(p, 'short_description'));
  const variations = asList(field(p, 'variations')).filter(isObject);
  return {
    method: 'catalog-record',
    locator: `products[${i}]`,
    scope: 'item',
    title: text(field(p, 'name')),
    description: description === null ? null : stripTags(description),
    url: text(field(p, 'permalink')),
    category: asList(field(p, 'categories'))
      .map((c) => (isObject(c) ? text(field(c, 'name')) : null))
      .filter((c): c is string => c !== null)
      .slice(0, 1),
    identifiers: { sku: text(field(p, 'sku')), platform: id ? { wooProductId: id } : null },
    images: asList(field(p, 'images'))
      .filter(isObject)
      .map((img) => ({ url: text(field(img, 'src')) ?? '', alt: text(field(img, 'alt')) }))
      .filter((img) => img.url !== ''),
    variants: variations.map((v) => {
      const vid = text(field(v, 'id'));
      return {
        id: vid,
        options: asList(field(v, 'attributes'))
          .filter(isObject)
          .map((a) => ({ name: text(field(a, 'name')) ?? '', value: text(field(a, 'value')) ?? '' }))
          .filter((o) => o.name && o.value),
        identifiers: { platform: vid ? { wooVariationId: vid } : null },
      };
    }),
    offers: [offer],
  };
}

/**
 * Normalizes catalog records the caller already has. Same product, variant and offer shapes as
 * `extractProducts`. No network access.
 */
export function extractCatalog(input: CatalogInput, options: CatalogOptions = {}): CatalogExtraction {
  const limits = resolveLimits(options.limits);
  if (!input || !FORMATS.includes(input.format)) throw new ProductExtractError('unsupported_format', `format must be one of ${FORMATS.join(', ')}`);
  const base = typeof input.url === 'string' ? resolveUrl(input.url, null) : null;
  if (!base?.ok) throw new ProductExtractError('invalid_input', 'url must be an absolute http or https URL without credentials');
  const fallback = options.currency === undefined ? null : currencyCode(options.currency);
  if (options.currency !== undefined && fallback === null) throw new ProductExtractError('invalid_input', 'currency must be a three-letter ISO 4217 code');
  const jsonLimits = { maxLength: limits.maxJsonLength, maxDepth: limits.maxJsonDepth, maxNodes: limits.maxJsonNodes };
  if (typeof input.data === 'string' && input.data.length > limits.maxJsonLength) throw new ProductExtractError('too_large', `data is longer than ${limits.maxJsonLength} characters`);
  const parsed = typeof input.data === 'string' ? parseJson(input.data, jsonLimits) : fromJs(input.data, jsonLimits);
  if (!parsed.ok) throw new ProductExtractError(parsed.reason === 'syntax' ? 'invalid_input' : 'too_large', `data could not be read (${parsed.reason})`);
  const diagnostics = new Diagnostics(limits.maxDiagnostics);
  const ctx = createContext({ baseUrl: base.url, limits, diagnostics, decimalSeparator: undefined, currency: fallback });
  if (parsed.notes.invalidEscapes > 0) diagnostics.add('malformed_json', `${parsed.notes.invalidEscapes} string(s) with an escape JSON does not define read as null`, 'document');
  if (parsed.notes.loneSurrogates > 0) diagnostics.add('json_repaired', `${parsed.notes.loneSurrogates} string(s) with unpaired surrogates; replaced with U+FFFD`, 'document');
  const origin = new URL(base.url).origin;
  const data = parsed.value;
  const candidates: ProductCandidate[] = [];
  const records = (key: string): JsonValue[] => {
    if (Array.isArray(data)) return data;
    if (isObject(data) && Array.isArray(data[key])) return data[key];
    if (isObject(data) && isObject(data[key.replace(/s$/, '')])) return [data[key.replace(/s$/, '')]!];
    return isObject(data) ? [data] : [];
  };
  const take = (list: JsonValue[]): JsonValue[] => {
    if (list.length > limits.maxProducts) diagnostics.add('limit_reached', `read ${limits.maxProducts} of ${list.length} records`, null);
    return list.slice(0, limits.maxProducts);
  };
  try {
    switch (input.format) {
      case 'shopify-products-json':
      case 'shopify-product-js': {
        const amounts = input.format === 'shopify-product-js' ? 'cents' : 'decimal';
        take(records('products')).forEach((p, i) => {
          if (!isObject(p) || !Array.isArray(p['variants'])) {
            diagnostics.add('unrecognized_record', 'record is not a Shopify product', `products[${i}]`);
            return;
          }
          candidates.push(shopifyProduct(p, ctx, { amounts, origin, currency: null, method: 'catalog-record', scope: 'item', locator: `products[${i}]` }));
        });
        break;
      }
      case 'woocommerce-store-api':
        take(records('products')).forEach((p, i) => {
          if (!isObject(p) || text(field(p, 'id')) === null) {
            diagnostics.add('unrecognized_record', 'record is not a Store API product', `products[${i}]`);
            return;
          }
          candidates.push(wooProduct(p, ctx, i));
        });
        break;
      case 'schema-org':
        candidates.push(...schemaCandidates([{ value: data, locator: 'document' }], ctx, 'json-ld').map((c) => ({ ...c, method: 'catalog-record' as const })));
        break;
    }
  } catch {
    diagnostics.add('adapter_failed', `${input.format} reader failed; records read before the failure are kept`, null);
  }
  const products = buildProducts(candidates, { limits, diagnostics, baseUrl: base.url, currency: fallback, adapter: null, pageUrls: [] });
  return { url: base.url, observedAt: options.observedAt ?? null, format: input.format, products, diagnostics: diagnostics.finish() };
}
