/** Caller-supplied CSS selectors: the last resort when a page has no structured data. */
import type { AdapterContext, CandidateOffer, ProductCandidate } from './candidate.ts';
import type { Page, PageElement } from './dom.ts';

/** A CSS selector, or a selector and the attribute to read instead of the text. */
export type SelectorRule = string | { selector: string; attribute?: string | undefined };

/**
 * Where to find each field. Values are read from the attribute given, else `content` on
 * `<meta>`, `src` on `<img>`, `href` on `<a>`/`<link>`, else the element's text.
 */
export interface SelectorRules {
  /** Limit every other selector to the first element matching this one. */
  scope?: string | undefined;
  title?: SelectorRule | undefined;
  description?: SelectorRule | undefined;
  brand?: SelectorRule | undefined;
  url?: SelectorRule | undefined;
  /** Current price; display text such as "$1,299.00" is accepted. */
  price?: SelectorRule | undefined;
  regularPrice?: SelectorRule | undefined;
  /** A currency code or symbol; otherwise the price text is checked for one. */
  currency?: SelectorRule | undefined;
  availability?: SelectorRule | undefined;
  /** Text stating a count ("12 in stock"); anything else is ignored. */
  stockQuantity?: SelectorRule | undefined;
  sku?: SelectorRule | undefined;
  mpn?: SelectorRule | undefined;
  gtin?: SelectorRule | undefined;
  /** Every match is an image, in document order. */
  images?: SelectorRule | undefined;
  /** Every match is one category level, broadest first (breadcrumbs). */
  category?: SelectorRule | undefined;
}

function read(el: PageElement, attribute: string | undefined): string | null {
  if (attribute) return el.attr(attribute);
  if (el.tag === 'meta') return el.attr('content');
  if (el.tag === 'img' || el.tag === 'source') return el.attr('src') ?? el.attr('data-src');
  if (el.tag === 'a' || el.tag === 'link') return el.attr('href');
  if (el.tag === 'input') return el.attr('value');
  return el.text();
}

const parts = (rule: SelectorRule): { selector: string; attribute: string | undefined } =>
  typeof rule === 'string' ? { selector: rule, attribute: undefined } : { selector: rule.selector, attribute: rule.attribute };

export function selectorCandidate(page: Page, rules: SelectorRules, ctx: AdapterContext): ProductCandidate | null {
  const root = rules.scope ? page.first(rules.scope) : null;
  if (rules.scope && !root) return null;
  const query = (selector: string): PageElement[] => (root ? root.all(selector) : page.all(selector));
  const one = (rule: SelectorRule | undefined): string | null => {
    if (!rule) return null;
    const { selector, attribute } = parts(rule);
    for (const el of query(selector)) {
      const v = read(el, attribute)?.trim();
      if (v) return v;
    }
    return null;
  };
  const many = (rule: SelectorRule | undefined, limit: number): string[] => {
    if (!rule) return [];
    const { selector, attribute } = parts(rule);
    return query(selector)
      .map((el) => read(el, attribute)?.trim() ?? '')
      .filter(Boolean)
      .slice(0, limit);
  };
  const priceText = one(rules.price);
  const regularText = one(rules.regularPrice);
  // A currency rule's text is stated by the page, so it goes to the merge as written (which
  // refuses it, rather than falling back, if it is not a code). Otherwise the price text decides.
  const statedCurrency = one(rules.currency);
  const currency = statedCurrency ?? (priceText ? ctx.currency(priceText) : null);
  const hint = ctx.currency(currency);
  const price = priceText === null ? null : ctx.amount(priceText, hint);
  const regular = regularText === null ? null : ctx.amount(regularText, ctx.currency(regularText) ?? hint);
  const availabilityText = one(rules.availability);
  const offer: CandidateOffer = {
    price: price === null ? null : { amount: price, currency },
    regularPrice: regular === null ? null : { amount: regular, currency: ctx.currency(regularText) ?? currency },
    availabilityText,
    availability: ctx.availability(availabilityText),
    stockQuantity: ctx.quantity(one(rules.stockQuantity)),
  };
  const candidate: ProductCandidate = {
    method: 'selector',
    locator: 'selectors',
    scope: 'page',
    title: one(rules.title),
    description: one(rules.description),
    brand: one(rules.brand),
    url: one(rules.url),
    identifiers: { sku: one(rules.sku), mpn: one(rules.mpn), gtin: one(rules.gtin) },
    images: many(rules.images, ctx.limits.maxImages).map((url) => ({ url })),
    category: many(rules.category, 20),
    offers: offer.price || offer.regularPrice || availabilityText || offer.stockQuantity != null ? [offer] : [],
  };
  const anything = candidate.title || candidate.offers?.length || candidate.identifiers?.sku || candidate.images?.length;
  return anything ? candidate : null;
}
