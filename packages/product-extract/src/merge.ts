/**
 * Candidates → normalized products. Each candidate is validated on its own, then candidates
 * that describe the same product are merged: a field keeps the value from the most trusted
 * method, and disagreements are kept as conflicts. Unrelated products are never merged.
 */
import type {
  CandidateIdentifiers,
  CandidateImage,
  CandidateMeasurements,
  CandidateOffer,
  CandidateVariant,
  ProductCandidate,
} from './candidate.ts';
import type { Diagnostics } from './context.ts';
import { compareDecimals, currencyCode, currencyFromText, isDecimal, sameDecimal } from './decimal.ts';
import type { Limits } from './limits.ts';
import type {
  Attribute,
  Availability,
  Conflict,
  ExtractionMethod,
  Identifiers,
  Measurement,
  Measurements,
  Money,
  Offer,
  OptionAxis,
  OptionValue,
  Product,
  ProductImage,
  SourceFact,
  SourceRef,
  Variant,
} from './types.ts';
import { resolveUrl } from './url.ts';
import { cleanText, readGtin, readIsbn } from './values.ts';

export const METHOD_ORDER: readonly ExtractionMethod[] = ['catalog-record', 'json-ld', 'embedded-json', 'microdata', 'platform-html', 'open-graph', 'selector'];
const rank = (m: ExtractionMethod): number => METHOD_ORDER.indexOf(m);

const AVAILABILITIES = new Set<Availability>(['in_stock', 'limited', 'out_of_stock', 'sold_out', 'preorder', 'presale', 'backorder', 'made_to_order', 'discontinued', 'reserved', 'online_only', 'in_store_only', 'unknown']);

type Value = string | number | boolean | Money | Measurement | string[];
interface Slot {
  value: Value;
  ref: SourceRef;
}
type Slots = Map<string, Slot>;

interface DraftOffer {
  slots: Slots;
  methods: Set<ExtractionMethod>;
}
interface DraftVariant {
  id: string | null;
  slots: Slots;
  platform: Map<string, Slot>;
  options: OptionValue[];
  offers: DraftOffer[];
  images: ProductImage[];
  attributes: Attribute[];
  methods: Set<ExtractionMethod>;
}
interface DraftProduct {
  id: string | null;
  scope: 'page' | 'item';
  slots: Slots;
  platform: Map<string, Slot>;
  images: ProductImage[];
  optionAxes: OptionAxis[];
  attributes: Attribute[];
  variants: DraftVariant[];
  offers: DraftOffer[];
  methods: Set<ExtractionMethod>;
  sources: SourceRef[];
  facts: SourceFact[];
  conflicts: Conflict[];
}

export interface MergeOptions {
  limits: Limits;
  diagnostics: Diagnostics;
  /** Page URL used to resolve relative URLs; null for catalog records with absolute URLs. */
  baseUrl: string | null;
  /** Currency assumed where the source states none. */
  currency: string | null;
  adapter: string | null;
  /** The page's own URL and canonical URL, used to recognize the page's main product. */
  pageUrls: string[];
}

function render(value: Value): string {
  if (Array.isArray(value)) return value.join(' > ');
  if (typeof value === 'object') {
    if ('amount' in value) return value.currency ? `${value.amount} ${value.currency}` : value.amount;
    return value.unit ? `${value.value} ${value.unit}` : value.value;
  }
  return String(value);
}

function equivalent(field: string, a: Value, b: Value): boolean {
  if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    if ('amount' in a && 'amount' in b) return sameDecimal(a.amount, b.amount) && (a.currency === b.currency || a.currency === null || b.currency === null);
    if ('value' in a && 'value' in b) return sameDecimal(a.value, b.value) && (a.unit ?? '').toLowerCase() === (b.unit ?? '').toLowerCase();
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.join('\u0000').toLowerCase() === b.join('\u0000').toLowerCase();
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    if (x === y) return true;
    // A GTIN written with or without leading zeros is the same number.
    if (field === 'gtin' || field.endsWith('.gtin')) return gtin14(x) === gtin14(y);
    // Open Graph and meta descriptions are often cut short versions of the same text.
    if (field === 'description') return x.startsWith(y) || y.startsWith(x);
    // "unknown" from one source does not contradict a stated availability.
    if (field.endsWith('availability')) return x === 'unknown' || y === 'unknown';
    // Wording differs between sources ("InStock", "7 in stock"); `availability` carries the meaning.
    if (field.endsWith('availabilityText')) return true;
    return false;
  }
  return a === b;
}

class Builder {
  readonly #o: MergeOptions;
  constructor(options: MergeOptions) {
    this.#o = options;
  }

  text(v: string | null | undefined, max = this.#o.limits.maxTextLength): string | null {
    return cleanText(v, max);
  }

  url(v: string | null | undefined, locator: string): string | null {
    if (!v) return null;
    const r = resolveUrl(v, this.#o.baseUrl);
    if (r.ok) return r.url;
    this.#o.diagnostics.add(r.problem, r.problem === 'unsupported_url_scheme' ? 'URL scheme refused' : 'URL not usable', locator);
    return null;
  }

  money(v: Money | null | undefined, locator: string): Money | null {
    if (!v || typeof v.amount !== 'string') return null;
    const amount = v.amount.trim();
    if (!isDecimal(amount)) {
      this.#o.diagnostics.add('invalid_amount', 'amount is not an exact non-negative decimal', locator);
      return null;
    }
    // The fallback applies only when the source stated no currency; a stated one that is not a
    // known code gives null, never the fallback.
    if (!v.currency || v.currency.trim() === '') return { amount, currency: this.#o.currency };
    const currency = currencyCode(v.currency) ?? currencySymbol(v.currency);
    if (currency === null) this.#o.diagnostics.add('invalid_currency', 'currency is not a known ISO 4217 code', locator);
    return { amount, currency };
  }

  measurement(v: { value: string; unit?: string | null | undefined } | null | undefined): Measurement | null {
    if (!v || typeof v.value !== 'string' || !isDecimal(v.value.trim())) return null;
    return { value: v.value.trim(), unit: this.text(v.unit ?? null, 40) };
  }

  images(list: CandidateImage[] | null | undefined, method: ExtractionMethod, locator: string): ProductImage[] {
    const out: ProductImage[] = [];
    const seen = new Set<string>();
    for (const img of list ?? []) {
      if (out.length >= this.#o.limits.maxImages) {
        this.#o.diagnostics.add('limit_reached', `kept ${this.#o.limits.maxImages} images`, locator);
        break;
      }
      const url = this.url(img.url, locator);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, alt: this.text(img.alt ?? null), position: out.length, license: this.url(img.license ?? null, locator), method });
    }
    return out;
  }

  attributes(list: { name: string; value: string; unit?: string | null | undefined }[] | null | undefined): Attribute[] {
    const out: Attribute[] = [];
    for (const a of list ?? []) {
      if (out.length >= this.#o.limits.maxAttributes) break;
      const name = this.text(a.name, 200);
      const value = this.text(a.value);
      if (name && value) out.push({ name, value, unit: this.text(a.unit ?? null, 40) });
    }
    return out;
  }

  identifiers(ids: CandidateIdentifiers | null | undefined, set: (field: string, value: Value) => void, platform: Map<string, Slot>, ref: SourceRef): void {
    if (!ids) return;
    for (const key of ['sku', 'mpn'] as const) {
      const v = this.text(ids[key] ?? null, 200);
      if (v) set(key, v);
    }
    const gtinText = this.text(ids.gtin ?? ids.ean ?? ids.upc ?? null, 40);
    if (gtinText) {
      const g = readGtin(gtinText);
      if (!g) this.#o.diagnostics.add('invalid_gtin', 'GTIN is not 8, 12, 13 or 14 digits', ref.locator);
      else {
        if (!g.valid) this.#o.diagnostics.add('invalid_gtin', 'GTIN check digit does not match', ref.locator);
        set('gtin', g.gtin);
        if (g.upc) set('upc', g.upc);
        if (g.ean) set('ean', g.ean);
        if (g.isbn) set('isbn', g.isbn);
      }
    }
    for (const key of ['upc', 'ean'] as const) {
      const v = this.text(ids[key] ?? null, 40);
      const g = v ? readGtin(v) : null;
      if (g?.valid) set(key, g.gtin);
    }
    const isbnText = this.text(ids.isbn ?? null, 40);
    if (isbnText) {
      const isbn = readIsbn(isbnText);
      if (isbn) set('isbn', isbn);
      else this.#o.diagnostics.add('invalid_gtin', 'ISBN check digit does not match', ref.locator);
    }
    for (const [k, v] of Object.entries(ids.platform ?? {})) {
      const key = this.text(k, 60);
      const value = typeof v === 'string' ? this.text(v, 200) : null;
      if (key && value && platform.size < 20) platform.set(key, { value, ref });
    }
  }

  measurements(m: CandidateMeasurements | null | undefined, set: (field: string, value: Value) => void): void {
    if (!m) return;
    for (const key of ['weight', 'width', 'height', 'depth'] as const) {
      const v = this.measurement(m[key] ?? null);
      if (v) set(key, v);
    }
  }

  offer(o: CandidateOffer, ref: SourceRef, facts: SourceFact[], prefix: string): DraftOffer {
    const slots: Slots = new Map();
    const set = (field: string, value: Value): void => {
      slots.set(field, { value, ref });
      record(facts, this.#o.limits.maxFacts, { ...ref, field: `${prefix}${field}`, value: render(value) });
    };
    const loc = ref.locator;
    for (const key of ['price', 'regularPrice', 'priceIncludingTax', 'priceExcludingTax', 'lowPrice', 'highPrice'] as const) {
      const m = this.money(o[key] ?? null, loc);
      if (m) set(key, m);
    }
    if (typeof o.taxIncluded === 'boolean') set('taxIncluded', o.taxIncluded);
    const price = slots.get('price')?.value as Money | undefined;
    const regular = slots.get('regularPrice')?.value as Money | undefined;
    if (typeof o.onSale === 'boolean') set('onSale', o.onSale);
    else if (price && regular && price.currency === regular.currency) set('onSale', compareDecimals(regular.amount, price.amount) > 0);
    const availability = o.availability && AVAILABILITIES.has(o.availability) ? o.availability : 'unknown';
    if (availability !== 'unknown') set('availability', availability);
    const availabilityText = this.text(o.availabilityText ?? null, 200);
    if (availabilityText) set('availabilityText', availabilityText);
    if (o.stockQuantity !== null && o.stockQuantity !== undefined) {
      if (Number.isSafeInteger(o.stockQuantity) && o.stockQuantity >= 0) set('stockQuantity', o.stockQuantity);
      else this.#o.diagnostics.add('invalid_quantity', 'stock quantity is not a non-negative whole number', loc);
    }
    const url = this.url(o.url ?? null, loc);
    if (url) set('url', url);
    for (const key of ['seller', 'condition', 'validUntil'] as const) {
      const v = this.text(o[key] ?? null, 200);
      if (v) set(key, v);
    }
    return { slots, methods: new Set([ref.method]) };
  }

  offers(list: CandidateOffer[] | null | undefined, ref: SourceRef, facts: SourceFact[], prefix: string): DraftOffer[] {
    const all = list ?? [];
    if (all.length > this.#o.limits.maxOffers) this.#o.diagnostics.add('limit_reached', `kept ${this.#o.limits.maxOffers} of ${all.length} offers`, ref.locator);
    return all
      .slice(0, this.#o.limits.maxOffers)
      .map((o) => this.offer(o, ref, facts, prefix))
      .filter((o) => o.slots.size > 0);
  }

  variant(v: CandidateVariant, ref: SourceRef, facts: SourceFact[], index: number): DraftVariant {
    const slots: Slots = new Map();
    const platform = new Map<string, Slot>();
    const id = this.text(v.id ?? null, 200);
    const label = id ?? v.identifiers?.sku ?? String(index);
    const prefix = `variant[${label}].`;
    const set = (field: string, value: Value): void => {
      slots.set(field, { value, ref });
      record(facts, this.#o.limits.maxFacts, { ...ref, field: `${prefix}${field}`, value: render(value) });
    };
    const title = this.text(v.title ?? null);
    if (title) set('title', title);
    const url = this.url(v.url ?? null, ref.locator);
    if (url) set('url', url);
    this.identifiers(v.identifiers, set, platform, ref);
    this.measurements(v.measurements, set);
    const options: OptionValue[] = [];
    for (const o of v.options ?? []) {
      const name = this.text(o.name, 200);
      const value = this.text(o.value, 200);
      if (name && value && options.length < 10) options.push({ name, value });
    }
    return {
      id,
      slots,
      platform,
      options,
      offers: this.offers(v.offers, ref, facts, `${prefix}offer.`),
      images: this.images(v.images, ref.method, ref.locator),
      attributes: this.attributes(v.attributes),
      methods: new Set([ref.method]),
    };
  }

  product(c: ProductCandidate): DraftProduct {
    const ref: SourceRef = { method: c.method, adapter: this.#o.adapter, locator: c.locator };
    const facts: SourceFact[] = [];
    const slots: Slots = new Map();
    const platform = new Map<string, Slot>();
    const set = (field: string, value: Value): void => {
      slots.set(field, { value, ref });
      record(facts, this.#o.limits.maxFacts, { ...ref, field, value: render(value) });
    };
    const title = this.text(c.title ?? null);
    if (title) set('title', title);
    const description = this.text(c.description ?? null, this.#o.limits.maxDescriptionLength);
    if (description) set('description', description);
    for (const key of ['brand', 'manufacturer'] as const) {
      const v = this.text(c[key] ?? null, 200);
      if (v) set(key, v);
    }
    const category = (c.category ?? []).map((x) => this.text(x, 200)).filter((x): x is string => x !== null).slice(0, 20);
    if (category.length) set('category', category);
    const url = this.url(c.url ?? null, c.locator);
    if (url) set('url', url);
    this.identifiers(c.identifiers, set, platform, ref);
    this.measurements(c.measurements, set);
    for (const f of (c.facts ?? []).slice(0, 20)) {
      const name = this.text(f?.field ?? null, 60);
      const value = this.text(f?.value ?? null, 200);
      if (name && value) record(facts, this.#o.limits.maxFacts, { ...ref, field: `source.${name}`, value });
    }
    const variantsIn = c.variants ?? [];
    if (variantsIn.length > this.#o.limits.maxVariants) this.#o.diagnostics.add('limit_reached', `kept ${this.#o.limits.maxVariants} of ${variantsIn.length} variants`, c.locator);
    const optionAxes: OptionAxis[] = [];
    for (const axis of c.optionAxes ?? []) {
      const name = this.text(axis.name, 200);
      if (!name || optionAxes.length >= 10) continue;
      optionAxes.push({ name, values: [...new Set(axis.values.map((v) => this.text(v, 200)).filter((v): v is string => v !== null))].slice(0, 500) });
    }
    return {
      id: this.text(c.id ?? null, 500),
      scope: c.scope,
      slots,
      platform,
      images: this.images(c.images, c.method, c.locator),
      optionAxes,
      attributes: this.attributes(c.attributes),
      variants: variantsIn.slice(0, this.#o.limits.maxVariants).map((v, i) => this.variant(v, ref, facts, i)),
      offers: this.offers(c.offers, ref, facts, 'offer.'),
      methods: new Set([c.method]),
      sources: [ref],
      facts,
      conflicts: [],
    };
  }
}

function record(facts: SourceFact[], max: number, fact: SourceFact): void {
  if (facts.length < max) facts.push(fact);
}

/** Merges `from` into `into`; on disagreement the slot from the more trusted method stays. */
function mergeSlots(into: Slots, from: Slots, prefix: string, conflicts: Conflict[]): void {
  for (const [field, slot] of from) {
    const mine = into.get(field);
    if (!mine) {
      into.set(field, slot);
      continue;
    }
    if (equivalent(field, mine.value, slot.value)) {
      // Prefer the version that states a currency.
      const a = mine.value;
      const b = slot.value;
      if (typeof a === 'object' && !Array.isArray(a) && 'amount' in a && a.currency === null && typeof b === 'object' && !Array.isArray(b) && 'amount' in b && b.currency !== null) {
        into.set(field, { value: { amount: a.amount, currency: b.currency }, ref: mine.ref });
      }
      continue;
    }
    const winner = rank(slot.ref.method) < rank(mine.ref.method) ? slot : mine;
    const loser = winner === slot ? mine : slot;
    into.set(field, winner);
    const name = `${prefix}${field}`;
    const existing = conflicts.find((c) => c.field === name);
    const fact = (s: Slot): SourceFact => ({ ...s.ref, field: name, value: render(s.value) });
    if (existing) {
      existing.chosen = render(winner.value);
      if (!existing.values.some((v) => v.locator === loser.ref.locator && v.value === render(loser.value))) existing.values.push(fact(loser));
    } else if (conflicts.length < 200) {
      conflicts.push({ field: name, chosen: render(winner.value), values: [fact(winner), fact(loser)] });
    }
  }
}

function mergePlatform(into: Map<string, Slot>, from: Map<string, Slot>, prefix: string, conflicts: Conflict[]): void {
  const a: Slots = new Map([...into].map(([k, v]) => [`platform.${k}`, v]));
  const b: Slots = new Map([...from].map(([k, v]) => [`platform.${k}`, v]));
  mergeSlots(a, b, prefix, conflicts);
  for (const [k, v] of a) into.set(k.slice('platform.'.length), v);
}

/** "€" or "£" alone names one currency; anything longer must be a code. */
const currencySymbol = (value: string): string | null => (value.trim().length === 1 ? currencyFromText(value.trim()) : null);

const currencyOf = (o: DraftOffer): string | null => {
  const m = (o.slots.get('price') ?? o.slots.get('lowPrice'))?.value as Money | undefined;
  return m?.currency ?? null;
};

function mergeOffers(into: DraftOffer[], from: DraftOffer[], prefix: string, conflicts: Conflict[], max: number): void {
  const used = new Set<DraftOffer>();
  for (const offer of from) {
    const c = currencyOf(offer);
    const seller = offer.slots.get('seller')?.value;
    const match = into.find((o) => {
      if (used.has(o)) return false;
      const oc = currencyOf(o);
      const os = o.slots.get('seller')?.value;
      return (c === null || oc === null || c === oc) && (seller === undefined || os === undefined || seller === os);
    });
    if (match) {
      used.add(match);
      mergeSlots(match.slots, offer.slots, `${prefix}offer.`, conflicts);
      for (const m of offer.methods) match.methods.add(m);
    } else if (into.length < max) {
      into.push(offer);
      used.add(offer);
    }
  }
}

function mergeImages(into: ProductImage[], from: ProductImage[], max: number): ProductImage[] {
  const seen = new Set(into.map((i) => i.url));
  const out = [...into];
  for (const img of from) {
    if (out.length >= max) break;
    if (!seen.has(img.url)) {
      seen.add(img.url);
      out.push(img);
    }
  }
  return out.map((img, position) => ({ ...img, position }));
}

function mergeAttributes(into: Attribute[], from: Attribute[], max: number): Attribute[] {
  const out = [...into];
  for (const a of from) {
    if (out.length >= max) break;
    if (!out.some((b) => b.name.toLowerCase() === a.name.toLowerCase() && b.value.toLowerCase() === a.value.toLowerCase())) out.push(a);
  }
  return out;
}

const slotText = (slots: Slots, field: string): string | null => {
  const v = slots.get(field)?.value;
  return typeof v === 'string' ? v : null;
};

/** A GTIN as 14 digits, so "012345678905" (UPC) and "0012345678905" (EAN) are one product. */
const gtin14 = (value: string): string => (/^\d{8,14}$/.test(value) ? value.padStart(14, '0') : value);

/**
 * A URL identifies a product only when it is not the page's own address: listings and product
 * pages often give every item the page URL (or "#", which resolves to it).
 */
const identityUrl = (slots: Slots, pageUrls: ReadonlySet<string>): string | null => {
  const url = slotText(slots, 'url');
  return url && !pageUrls.has(url) ? url : null;
};

function variantIdentity(v: DraftVariant, pageUrls: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const [k, s] of v.platform) ids.add(`p:${k}:${String(s.value)}`);
  if (v.id) ids.add(`id:${v.id}`);
  const sku = slotText(v.slots, 'sku');
  if (sku) ids.add(`sku:${sku.toLowerCase()}`);
  const gtin = slotText(v.slots, 'gtin');
  if (gtin) ids.add(`gtin:${gtin14(gtin)}`);
  const url = identityUrl(v.slots, pageUrls);
  if (url) ids.add(`url:${url}`);
  if (v.options.length) ids.add(`opt:${v.options.map((o) => `${o.name.toLowerCase()}=${o.value.toLowerCase()}`).sort().join('|')}`);
  return ids;
}

const intersects = (a: Set<string>, b: Set<string>): boolean => [...a].some((x) => b.has(x));

function mergeVariants(into: DraftVariant[], from: DraftVariant[], conflicts: Conflict[], o: MergeOptions, locator: string): void {
  const pageUrls = new Set(o.pageUrls);
  for (const v of from) {
    const ids = variantIdentity(v, pageUrls);
    const matches = into.filter((w) => intersects(variantIdentity(w, pageUrls), ids));
    if (matches.length === 1) {
      const w = matches[0]!;
      const prefix = `variant[${variantLabel(w, v, into.indexOf(w))}].`;
      mergeSlots(w.slots, v.slots, prefix, conflicts);
      mergePlatform(w.platform, v.platform, prefix, conflicts);
      if (w.options.length === 0) w.options = v.options;
      mergeOffers(w.offers, v.offers, prefix, conflicts, o.limits.maxOffers);
      w.images = mergeImages(w.images, v.images, o.limits.maxImages);
      w.attributes = mergeAttributes(w.attributes, v.attributes, o.limits.maxAttributes);
      for (const m of v.methods) w.methods.add(m);
      continue;
    }
    if (matches.length > 1) o.diagnostics.add('ambiguous_variant', 'a variant matched several variants; kept separately', locator);
    if (into.length < o.limits.maxVariants) into.push(v);
  }
}

function mergeProducts(into: DraftProduct, from: DraftProduct, o: MergeOptions): void {
  mergeSlots(into.slots, from.slots, '', into.conflicts);
  mergePlatform(into.platform, from.platform, '', into.conflicts);
  into.id ??= from.id;
  into.images = mergeImages(into.images, from.images, o.limits.maxImages);
  into.attributes = mergeAttributes(into.attributes, from.attributes, o.limits.maxAttributes);
  for (const axis of from.optionAxes) {
    const mine = into.optionAxes.find((a) => a.name.toLowerCase() === axis.name.toLowerCase());
    if (mine) mine.values = [...new Set([...mine.values, ...axis.values])];
    else into.optionAxes.push(axis);
  }
  mergeVariants(into.variants, from.variants, into.conflicts, o, from.sources[0]?.locator ?? '');
  // A page-level price (Open Graph, a theme's price box) describes whichever variant is shown;
  // when the product has variants and no product-level offer it stays a product-level offer.
  mergeOffers(into.offers, from.offers, '', into.conflicts, o.limits.maxOffers);
  for (const m of from.methods) into.methods.add(m);
  into.sources.push(...from.sources);
  for (const f of from.facts) record(into.facts, o.limits.maxFacts, f);
  if (from.scope === 'item') into.scope = 'item';
}

/** Identity keys that are safe to merge on: ids, SKUs, GTINs and URLs other than the page's own. */
function strongIdentity(p: DraftProduct, pageUrls: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  if (p.id) ids.add(`id:${p.id}`);
  for (const [k, s] of p.platform) if (k !== 'productGroupId') ids.add(`p:${k}:${String(s.value)}`);
  const sku = slotText(p.slots, 'sku');
  if (sku) ids.add(`sku:${sku.toLowerCase()}`);
  const gtin = slotText(p.slots, 'gtin');
  if (gtin) ids.add(`gtin:${gtin14(gtin)}`);
  const url = identityUrl(p.slots, pageUrls);
  if (url) ids.add(`url:${url}`);
  return ids;
}

/**
 * Two products are certainly different when both state an SKU, a GTIN or the same kind of
 * platform id (`shopifyProductId`, `wooProductId` …) and the values differ.
 */
function contradicts(a: DraftProduct, b: DraftProduct): boolean {
  for (const f of ['sku', 'gtin'] as const) {
    const x = slotText(a.slots, f);
    const y = slotText(b.slots, f);
    if (x && y && (f === 'gtin' ? gtin14(x) !== gtin14(y) : x.toLowerCase() !== y.toLowerCase())) return true;
  }
  for (const [key, slot] of a.platform) {
    const other = b.platform.get(key);
    if (other && String(other.value) !== String(slot.value)) return true;
  }
  return false;
}

const normTitle = (p: DraftProduct): string | null => slotText(p.slots, 'title')?.toLowerCase().replace(/\s+/g, ' ') ?? null;

function keyFor(p: DraftProduct): string {
  // Prefer a platform id ("shopifyProductId") over other platform keys ("shopifyHandle").
  const platform = [...p.platform]
    .filter(([k]) => k !== 'productGroupId')
    .sort(([a], [b]) => Number(b.endsWith('Id')) - Number(a.endsWith('Id')) || (a < b ? -1 : 1))[0];
  if (platform) return `${platform[0]}:${String(platform[1].value)}`;
  if (p.id) return `id:${p.id}`;
  const sku = slotText(p.slots, 'sku');
  if (sku) return `sku:${sku}`;
  const gtin = slotText(p.slots, 'gtin');
  if (gtin) return `gtin:${gtin}`;
  const url = slotText(p.slots, 'url');
  if (url) return `url:${url}`;
  return 'product';
}

/** How a variant is named in conflict fields: an SKU, id or options either source states, else its position. */
function variantLabel(w: DraftVariant, v: DraftVariant, index: number): string {
  for (const x of [w, v]) {
    const sku = slotText(x.slots, 'sku');
    if (sku) return sku;
  }
  for (const x of [w, v]) {
    if (x.id) return x.id;
    const platform = [...x.platform].sort(([a], [b]) => (a < b ? -1 : 1))[0];
    if (platform) return String(platform[1].value);
  }
  for (const x of [w, v]) if (x.options.length) return x.options.map((o) => `${o.name}=${o.value}`).join('|');
  return `#${index + 1}`;
}

function variantKey(v: DraftVariant, index: number): string {
  const platform = [...v.platform].sort(([a], [b]) => (a < b ? -1 : 1))[0];
  if (platform) return `${platform[0]}:${String(platform[1].value)}`;
  if (v.id) return `id:${v.id}`;
  const sku = slotText(v.slots, 'sku');
  if (sku) return `sku:${sku}`;
  const gtin = slotText(v.slots, 'gtin');
  if (gtin) return `gtin:${gtin}`;
  const url = slotText(v.slots, 'url');
  if (url) return `url:${url}`;
  if (v.options.length) return `options:${v.options.map((o) => `${o.name}=${o.value}`).join('|')}`;
  return `variant-${index + 1}`;
}

function unique(key: string, used: Set<string>): string {
  let k = key;
  for (let n = 2; used.has(k); n++) k = `${key}#${n}`;
  used.add(k);
  return k;
}

const get = <T extends Value>(slots: Slots, field: string): T | null => (slots.get(field)?.value as T | undefined) ?? null;

function identifiersOut(slots: Slots, platform: Map<string, Slot>): Identifiers {
  return {
    sku: get(slots, 'sku'),
    mpn: get(slots, 'mpn'),
    gtin: get(slots, 'gtin'),
    upc: get(slots, 'upc'),
    ean: get(slots, 'ean'),
    isbn: get(slots, 'isbn'),
    platform: Object.fromEntries([...platform].map(([k, s]) => [k, String(s.value)])),
  };
}

function measurementsOut(slots: Slots): Measurements {
  return { weight: get(slots, 'weight'), width: get(slots, 'width'), height: get(slots, 'height'), depth: get(slots, 'depth') };
}

function offerOut(o: DraftOffer): Offer {
  const s = o.slots;
  return {
    price: get(s, 'price'),
    regularPrice: get(s, 'regularPrice'),
    onSale: get(s, 'onSale'),
    taxIncluded: get(s, 'taxIncluded'),
    priceIncludingTax: get(s, 'priceIncludingTax'),
    priceExcludingTax: get(s, 'priceExcludingTax'),
    lowPrice: get(s, 'lowPrice'),
    highPrice: get(s, 'highPrice'),
    availability: (get<string>(s, 'availability') as Availability | null) ?? 'unknown',
    availabilityText: get(s, 'availabilityText'),
    stockQuantity: get(s, 'stockQuantity'),
    url: get(s, 'url'),
    seller: get(s, 'seller'),
    condition: get(s, 'condition'),
    validUntil: get(s, 'validUntil'),
    methods: METHOD_ORDER.filter((m) => o.methods.has(m)),
  };
}

function productOut(p: DraftProduct, key: string): Product {
  const usedVariantKeys = new Set<string>();
  return {
    key,
    title: get(p.slots, 'title'),
    description: get(p.slots, 'description'),
    brand: get(p.slots, 'brand'),
    manufacturer: get(p.slots, 'manufacturer'),
    category: get<string[]>(p.slots, 'category') ?? [],
    url: get(p.slots, 'url'),
    identifiers: identifiersOut(p.slots, p.platform),
    images: p.images,
    optionAxes: p.optionAxes,
    attributes: p.attributes,
    measurements: measurementsOut(p.slots),
    variants: p.variants.map((v, i) => ({
      key: unique(variantKey(v, i), usedVariantKeys),
      title: get(v.slots, 'title'),
      url: get(v.slots, 'url'),
      options: v.options,
      identifiers: identifiersOut(v.slots, v.platform),
      offers: v.offers.map(offerOut),
      images: v.images,
      attributes: v.attributes,
      measurements: measurementsOut(v.slots),
      methods: METHOD_ORDER.filter((m) => v.methods.has(m)),
    })) satisfies Variant[],
    offers: p.offers.map(offerOut),
    methods: METHOD_ORDER.filter((m) => p.methods.has(m)),
    sources: p.sources,
    facts: p.facts,
    conflicts: p.conflicts,
  };
}

/**
 * Normalizes and merges candidates.
 * 1. Item candidates (each structured record) merge only on a shared id, SKU, GTIN or URL.
 * 2. Page candidates (what the page says about its main product) merge into the one item that
 *    shares an identity, else the one with the same title, else the only item, else the item
 *    at the page URL. When none of these settles it, they stay separate and a diagnostic says so.
 */
export function buildProducts(candidates: ProductCandidate[], options: MergeOptions): Product[] {
  const b = new Builder(options);
  const sorted = [...candidates].sort((x, y) => rank(x.method) - rank(y.method));
  const drafts = sorted.map((c) => b.product(c)).filter((d) => d.slots.size > 0 || d.offers.length > 0 || d.variants.length > 0 || d.images.length > 0);
  let items: DraftProduct[] = [];
  const pages: DraftProduct[] = [];
  for (const d of drafts) (d.scope === 'item' ? items : pages).push(d);
  // Merging compares candidates pairwise, so bound the work before it starts.
  const itemCap = options.limits.maxProducts * 2;
  if (items.length > itemCap) {
    options.diagnostics.add('limit_reached', `read ${itemCap} of ${items.length} product records`, null);
    items = items.slice(0, itemCap);
  }

  const merged: DraftProduct[] = [];
  const pageUrls = new Set(options.pageUrls);
  for (const d of items) {
    const ids = strongIdentity(d, pageUrls);
    const match = merged.find((m) => !contradicts(m, d) && intersects(strongIdentity(m, pageUrls), ids));
    if (match) {
      mergeProducts(match, d, options);
      continue;
    }
    if (ids.size === 0) {
      // Records with no identity but the page URL (a JSON-LD and a microdata copy of the same
      // product) join on an equal title; different titles stay apart.
      const loose = merged.filter((m) => strongIdentity(m, pageUrls).size === 0 && !contradicts(m, d));
      const title = normTitle(d);
      const same = title ? loose.filter((m) => normTitle(m) === title) : [];
      if (same.length === 1) {
        mergeProducts(same[0]!, d, options);
        continue;
      }
      if (loose.length > 0) {
        options.diagnostics.add('ambiguous_candidate', 'records with no identity but the page URL differ in title; kept separately', d.sources[0]?.locator ?? null);
      }
    }
    merged.push(d);
  }

  const pageProducts: DraftProduct[] = [];
  for (const d of pages) {
    const pool = merged.length ? merged : pageProducts;
    const candidatesFor = pool.filter((m) => !contradicts(m, d));
    const ids = strongIdentity(d, pageUrls);
    let target: DraftProduct | undefined;
    const byId = candidatesFor.filter((m) => intersects(strongIdentity(m, pageUrls), ids));
    if (byId.length === 1) target = byId[0];
    else if (byId.length === 0) {
      const title = normTitle(d);
      const byTitle = title ? candidatesFor.filter((m) => normTitle(m) === title) : [];
      // Page titles often append the store name: "Planter — Example Studio".
      const within = title ? candidatesFor.filter((m) => (normTitle(m)?.length ?? 0) >= 3 && title.startsWith(normTitle(m)!)) : [];
      if (byTitle.length === 1) target = byTitle[0];
      else if (byTitle.length === 0 && within.length === 1) target = within[0];
      else if (pool.length === 1 && candidatesFor.length === 1) target = candidatesFor[0];
      else {
        const atPage = candidatesFor.filter((m) => pageUrls.has(slotText(m.slots, 'url') ?? ''));
        if (atPage.length === 1) target = atPage[0];
      }
    }
    if (target) mergeProducts(target, d, options);
    else {
      if (candidatesFor.length > 0) options.diagnostics.add('ambiguous_candidate', `${d.sources[0]?.method ?? 'page'} data matched no single product; kept separately`, d.sources[0]?.locator ?? null);
      (merged.length ? merged : pageProducts).push(d);
    }
  }
  const all = merged.length ? merged : pageProducts;
  if (all.length > options.limits.maxProducts) options.diagnostics.add('limit_reached', `kept ${options.limits.maxProducts} of ${all.length} products`, null);
  const used = new Set<string>();
  return all.slice(0, options.limits.maxProducts).map((p) => productOut(p, unique(keyFor(p), used)));
}
