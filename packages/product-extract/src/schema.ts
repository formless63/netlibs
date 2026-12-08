/** schema.org Product / ProductGroup / Offer objects (from JSON-LD or microdata) → candidates. */
import type {
  AdapterContext,
  CandidateAttribute,
  CandidateIdentifiers,
  CandidateImage,
  CandidateMeasurement,
  CandidateMeasurements,
  CandidateOffer,
  CandidateVariant,
  ProductCandidate,
} from './candidate.ts';
import { asList, field, isObject, JsonNumber, text, type JsonObject, type JsonValue } from './json.ts';
import type { ExtractionMethod, Money, OptionAxis, OptionValue } from './types.ts';
import { compareDecimals, sameDecimal } from './decimal.ts';
import { stripTags } from './values.ts';

const PRODUCT_TYPES = new Set(['product', 'productgroup', 'individualproduct', 'productmodel', 'someproducts', 'vehicle', 'car', 'motorcycle']);
const OFFER_TYPES = new Set(['offer', 'aggregateoffer']);
const REGULAR_PRICE_TYPES = new Set(['listprice', 'strikethroughprice', 'regularprice', 'srp', 'msrp', 'maximumretailprice']);

/** Lower-cased local type names: "https://schema.org/Product" and "Product" both give "product". */
export function typesOf(node: JsonObject): string[] {
  return asList(node['@type'])
    .map((t) => text(t))
    .filter((t): t is string => t !== null)
    .map((t) => t.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '').toLowerCase());
}

export const isProductNode = (node: JsonObject): boolean => typesOf(node).some((t) => PRODUCT_TYPES.has(t));
export const isGroupNode = (node: JsonObject): boolean => typesOf(node).includes('productgroup');

/** The local name at the end of a schema.org URL value ("https://schema.org/size" → "size"). */
interface Spec {
  money: Money;
  type: string;
  vat: boolean | null;
  perUnit: boolean;
}

const tail = (value: string): string => value.replace(/^https?:\/\/schema\.org\//i, '').replace(/^schema:/i, '');

/** Resolves `{ "@id": … }` references against nodes defined elsewhere on the page. */
export type Deref = (value: JsonValue | undefined) => JsonValue | undefined;

function nameOf(value: JsonValue | undefined, deref: Deref): string | null {
  for (const v of asList(deref(value))) {
    const d = deref(v);
    const t = text(d);
    if (t !== null) return t;
    if (isObject(d)) {
      const n = text(field(d, 'name')) ?? text(field(d, 'legalName'));
      if (n !== null) return n;
    }
  }
  return null;
}

function boolOf(value: JsonValue | undefined): boolean | null {
  if (typeof value === 'boolean') return value;
  const t = text(value)?.toLowerCase();
  if (t === 'true' || t === 'https://schema.org/true' || t === 'http://schema.org/true') return true;
  if (t === 'false' || t === 'https://schema.org/false' || t === 'http://schema.org/false') return false;
  return null;
}

/** "1,500" (grouping) → "1500"; "1,5" (decimal comma) → "1.5"; "2.25" stays; anything else null. */
function quantityNumber(raw: string): string | null {
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw)) return raw.replace(/,/g, '');
  if (/^\d+,\d{1,2}$/.test(raw)) return raw.replace(',', '.');
  if (/^\d+(?:\.\d+)?$/.test(raw)) return raw;
  return null;
}

function measurement(input: JsonValue | undefined, ctx: AdapterContext, deref: Deref): CandidateMeasurement | null {
  const v = deref(input);
  if (isObject(v)) {
    const raw = field(v, 'value');
    const amount = raw instanceof JsonNumber ? ctx.amount(raw) : quantityNumber(text(raw)?.trim() ?? '');
    if (amount === null) return null;
    return { value: amount, unit: text(field(v, 'unitCode')) ?? text(field(v, 'unitText')) };
  }
  const t = text(v);
  if (t === null) return null;
  const m = /^\s*(\d[\d.,]*)\s*([A-Za-z"']{1,10})?\s*$/.exec(t);
  if (!m) return null;
  const value = quantityNumber(m[1]!);
  return value === null ? null : { value, unit: m[2] ?? null };
}

function measurementsOf(node: JsonObject, ctx: AdapterContext, deref: Deref): CandidateMeasurements {
  return {
    weight: measurement(field(node, 'weight'), ctx, deref),
    width: measurement(field(node, 'width'), ctx, deref),
    height: measurement(field(node, 'height'), ctx, deref),
    depth: measurement(field(node, 'depth'), ctx, deref),
  };
}

function imagesOf(value: JsonValue | undefined, deref: Deref, limit: number): CandidateImage[] {
  const out: CandidateImage[] = [];
  for (const raw of asList(deref(value))) {
    if (out.length >= limit) break;
    const v = deref(raw);
    const url = text(v);
    if (url !== null) {
      out.push({ url });
      continue;
    }
    if (isObject(v)) {
      const u = text(field(v, 'contentUrl')) ?? text(field(v, 'url'));
      if (u !== null) out.push({ url: u, alt: text(field(v, 'caption')) ?? text(field(v, 'name')), license: text(field(v, 'license')) });
    }
  }
  return out;
}

function identifiersOf(node: JsonObject): CandidateIdentifiers {
  const gtin = text(field(node, 'gtin')) ?? text(field(node, 'gtin14')) ?? text(field(node, 'gtin13')) ?? text(field(node, 'gtin12')) ?? text(field(node, 'gtin8'));
  const group = text(field(node, 'productGroupID'));
  return {
    sku: text(field(node, 'sku')),
    mpn: text(field(node, 'mpn')),
    gtin,
    isbn: text(field(node, 'isbn')),
    platform: group === null ? null : { productGroupId: group },
  };
}

const OPTION_PROPERTIES = ['color', 'size', 'material', 'pattern', 'suggestedAge', 'suggestedGender'];

function attributesOf(node: JsonObject, deref: Deref, limit: number): CandidateAttribute[] {
  const out: CandidateAttribute[] = [];
  for (const raw of asList(deref(field(node, 'additionalProperty')))) {
    if (out.length >= limit) break;
    const p = deref(raw);
    if (!isObject(p)) continue;
    const name = text(field(p, 'name')) ?? text(field(p, 'propertyID'));
    const value = text(field(p, 'value')) ?? nameOf(field(p, 'value'), deref);
    if (name !== null && value !== null) out.push({ name, value, unit: text(field(p, 'unitCode')) ?? text(field(p, 'unitText')) });
  }
  for (const key of OPTION_PROPERTIES) {
    const value = nameOf(node[key], deref);
    if (value !== null && out.length < limit) out.push({ name: key, value });
  }
  return out;
}

function money(amount: string | null, currency: string | null): Money | null {
  return amount === null ? null : { amount, currency };
}

/** schema.org Offer or AggregateOffer → offers (an AggregateOffer's nested offers are included). */
function offersOf(value: JsonValue | undefined, ctx: AdapterContext, deref: Deref, depth = 0): CandidateOffer[] {
  const out: CandidateOffer[] = [];
  for (const raw of asList(deref(value))) {
    if (out.length >= ctx.limits.maxOffers) break;
    const o = deref(raw);
    if (!isObject(o)) continue;
    const types = typesOf(o);
    if (types.length > 0 && !types.some((t) => OFFER_TYPES.has(t))) continue;
    // Amounts keep the currency text their own source stated; validation happens once, later.
    const rawCurrency = text(field(o, 'priceCurrency'));
    const hint = ctx.currency(rawCurrency);
    const offer: CandidateOffer = {};
    const stated = ctx.amount(field(o, 'price'), hint);
    let price: Money | null = stated === null ? null : { amount: stated, currency: rawCurrency };
    const specs: Spec[] = [];
    for (const specRaw of asList(deref(field(o, 'priceSpecification')))) {
      const spec = deref(specRaw);
      if (!isObject(spec)) continue;
      const parts = typesOf(spec).includes('compoundpricespecification')
        ? asList(deref(field(spec, 'priceComponent'))).map(deref).filter(isObject)
        : [spec];
      for (const s of parts.slice(0, 20)) {
        const specCurrency = text(field(s, 'priceCurrency')) ?? rawCurrency;
        const amount = ctx.amount(field(s, 'price'), ctx.currency(specCurrency) ?? hint);
        if (amount === null) continue;
        specs.push({
          money: { amount, currency: specCurrency },
          type: tail(text(field(s, 'priceType')) ?? '').toLowerCase(),
          vat: boolOf(field(s, 'valueAddedTaxIncluded')),
          // A price per kilogram or per 100 ml is not the item's price.
          perUnit: field(s, 'referenceQuantity') !== undefined,
        });
      }
    }
    const regular = specs.find((sp) => REGULAR_PRICE_TYPES.has(sp.type))?.money ?? null;
    const sale = specs.find((sp) => sp.type === 'saleprice' && !sp.perUnit) ?? null;
    const plain = specs.filter((sp) => sp.type === '' && !sp.perUnit);
    price ??= sale?.money ?? plain[0]?.money ?? null;
    const same = (a: Money, b: Money): boolean => {
      const x = ctx.currency(a.currency);
      const y = ctx.currency(b.currency);
      return sameDecimal(a.amount, b.amount) && (x === null || y === null || x === y);
    };
    offer.price = price;
    offer.regularPrice = regular;
    if (sale && price && same(sale.money, price)) offer.onSale = true;
    else if (price && regular && ctx.currency(price.currency) === ctx.currency(regular.currency)) offer.onSale = compareDecimals(regular.amount, price.amount) > 0;
    for (const sp of [...(sale ? [sale] : []), ...plain]) {
      if (sp.vat === null) continue;
      // `taxIncluded` describes `price`, so only a specification of that same amount can set it.
      if (price && same(sp.money, price) && offer.taxIncluded == null) offer.taxIncluded = sp.vat;
      if (sp.vat) offer.priceIncludingTax ??= sp.money;
      else offer.priceExcludingTax ??= sp.money;
    }
    const low = ctx.amount(field(o, 'lowPrice', 'minPrice'), hint);
    const high = ctx.amount(field(o, 'highPrice', 'maxPrice'), hint);
    offer.lowPrice = low === null ? null : { amount: low, currency: rawCurrency };
    offer.highPrice = high === null ? null : { amount: high, currency: rawCurrency };
    const availability = text(field(o, 'availability'));
    offer.availabilityText = availability;
    offer.availability = ctx.availability(availability);
    const level = deref(field(o, 'inventoryLevel'));
    const levelValue = isObject(level) ? field(level, 'value') : level;
    if (levelValue instanceof JsonNumber || typeof levelValue === 'string') {
      const n = /^\d{1,15}$/.test(text(levelValue) ?? '') ? Number(text(levelValue)) : null;
      if (n === null) ctx.diagnostic('invalid_quantity', 'inventoryLevel is not a whole number', null);
      offer.stockQuantity = n;
    }
    offer.url = text(field(o, 'url'));
    offer.seller = nameOf(field(o, 'seller'), deref);
    const condition = text(field(o, 'itemCondition'));
    offer.condition = condition === null ? null : tail(condition);
    offer.validUntil = text(field(o, 'priceValidUntil'));
    offer.identifiers = identifiersOf(o);
    if (types.includes('aggregateoffer') && depth < 2) {
      const nested = offersOf(field(o, 'offers'), ctx, deref, depth + 1);
      if (nested.length > 0) {
        out.push(...nested.slice(0, ctx.limits.maxOffers - out.length));
        // The aggregate still carries the range.
        if (offer.lowPrice || offer.highPrice) out.push({ lowPrice: offer.lowPrice, highPrice: offer.highPrice, availability: offer.availability, availabilityText: offer.availabilityText });
        continue;
      }
    }
    out.push(offer);
  }
  return out;
}

const hasDistinct = (values: (string | null | undefined)[]): boolean =>
  values.every((v) => v) && new Set(values).size === values.length;

/** Several offers that each name their own SKU (or variant URL) describe variants, not sellers. */
function offersAsVariants(offers: CandidateOffer[]): CandidateVariant[] | null {
  if (offers.length < 2) return null;
  const skus = offers.map((o) => o.identifiers?.sku);
  const urls = offers.map((o) => (o.url && o.url.includes('?') ? o.url : null));
  if (!hasDistinct(skus) && !hasDistinct(urls)) return null;
  return offers.map((offer) => ({ url: offer.url, identifiers: offer.identifiers, offers: [{ ...offer, identifiers: null }] }));
}

function variantOf(node: JsonObject, axes: string[], ctx: AdapterContext, deref: Deref): CandidateVariant {
  const attributes = attributesOf(node, deref, ctx.limits.maxAttributes);
  const options: OptionValue[] = [];
  for (const axis of axes) {
    const hit = attributes.find((a) => a.name.toLowerCase() === axis.toLowerCase());
    if (hit) options.push({ name: axis, value: hit.value });
  }
  return {
    id: text(node['@id']),
    title: text(field(node, 'name')),
    url: text(field(node, 'url')),
    options,
    identifiers: identifiersOf(node),
    offers: offersOf(field(node, 'offers'), ctx, deref),
    images: imagesOf(field(node, 'image'), deref, ctx.limits.maxImages),
    attributes,
    measurements: measurementsOf(node, ctx, deref),
  };
}

/**
 * Converts one Product or ProductGroup. `extraVariants` are Product nodes elsewhere on the page
 * that point at this group with `isVariantOf` or `inProductGroupWithID`.
 */
export function schemaProduct(
  node: JsonObject,
  ctx: AdapterContext,
  deref: Deref,
  method: ExtractionMethod,
  locator: string,
  extraVariants: JsonObject[] = [],
): ProductCandidate {
  const group = isGroupNode(node);
  const axes = asList(field(node, 'variesBy'))
    .map((v) => text(v))
    .filter((v): v is string => v !== null)
    .map(tail);
  const variantNodes = [...(group ? asList(deref(field(node, 'hasVariant'))).map(deref).filter(isObject) : []), ...extraVariants];
  let variants: CandidateVariant[] = variantNodes.slice(0, ctx.limits.maxVariants).map((v) => variantOf(v, axes, ctx, deref));
  if (variantNodes.length > ctx.limits.maxVariants) ctx.diagnostic('limit_reached', `kept ${ctx.limits.maxVariants} of ${variantNodes.length} variants`, locator);
  let offers = offersOf(field(node, 'offers'), ctx, deref);
  if (variants.length === 0) {
    const split = offersAsVariants(offers);
    if (split) {
      variants = split;
      offers = [];
    }
  }
  const optionAxes: OptionAxis[] = axes.map((name) => ({
    name,
    values: [...new Set(variants.flatMap((v) => (v.options ?? []).filter((o) => o.name === name).map((o) => o.value)))],
  }));
  const description = text(field(node, 'description'));
  const category = asList(deref(field(node, 'category')))
    .map((c) => text(deref(c)) ?? nameOf(c, deref))
    .filter((c): c is string => c !== null)
    .flatMap((c) => (c.includes('>') ? c.split('>') : [c]))
    .map((c) => c.trim())
    .filter(Boolean);
  const ids = identifiersOf(node);
  return {
    method,
    locator,
    scope: 'item',
    id: text(node['@id']) ?? (group ? text(field(node, 'productGroupID')) : null),
    title: text(field(node, 'name')),
    description: description === null ? null : stripTags(description),
    brand: nameOf(field(node, 'brand'), deref),
    manufacturer: nameOf(field(node, 'manufacturer'), deref),
    category,
    url: text(field(node, 'url')),
    identifiers: ids,
    images: imagesOf(field(node, 'image'), deref, ctx.limits.maxImages),
    optionAxes,
    attributes: attributesOf(node, deref, ctx.limits.maxAttributes),
    measurements: measurementsOf(node, ctx, deref),
    variants,
    offers,
  };
}
