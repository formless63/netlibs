/** Open Graph and the `product:` / `og:price:` meta properties some storefronts add. */
import type { AdapterContext, CandidateOffer, ProductCandidate } from './candidate.ts';
import type { Page } from './dom.ts';

/**
 * A page-scope candidate when the page declares `og:type` product (or states a product price).
 * Title, description, image and URL alone do not make a product: every page has those.
 */
export function openGraphCandidate(page: Page, ctx: AdapterContext): ProductCandidate | null {
  const one = (...names: string[]): string | null => {
    for (const n of names) {
      const v = page.meta(n)[0]?.trim();
      if (v) return v;
    }
    return null;
  };
  const type = one('og:type')?.toLowerCase() ?? null;
  const priceText = one('product:price:amount', 'og:price:amount');
  const isProduct = type === 'product' || type === 'og:product' || type === 'product.item' || priceText !== null;
  if (!isProduct) return null;
  // Currency text as stated; the merge validates it.
  const currency = one('product:price:currency', 'og:price:currency');
  const hint = ctx.currency(currency);
  const amount = (v: string | null): string | null => (v === null ? null : ctx.amount(v, hint));
  const price = amount(priceText);
  const sale = amount(one('product:sale_price:amount'));
  const original = amount(one('product:original_price:amount'));
  const offer: CandidateOffer = {
    price: sale !== null ? { amount: sale, currency: one('product:sale_price:currency') ?? currency } : price === null ? null : { amount: price, currency },
    regularPrice:
      original !== null
        ? { amount: original, currency: one('product:original_price:currency') ?? currency }
        : sale !== null && price !== null
          ? { amount: price, currency }
          : null,
    onSale: sale !== null ? true : null,
    availabilityText: one('product:availability', 'og:availability'),
    availability: ctx.availability(one('product:availability', 'og:availability')),
    condition: one('product:condition'),
  };
  const hasOffer = offer.price || offer.availabilityText;
  const images = page
    .meta('og:image')
    .concat(page.meta('og:image:secure_url'))
    .filter(Boolean)
    .slice(0, ctx.limits.maxImages)
    .map((url) => ({ url, alt: one('og:image:alt') }));
  return {
    method: 'open-graph',
    locator: 'meta[og]',
    scope: 'page',
    title: one('og:title'),
    description: one('og:description'),
    brand: one('product:brand', 'og:brand'),
    url: one('og:url'),
    category: one('product:category') ? [one('product:category')!] : null,
    identifiers: { sku: one('product:retailer_item_id', 'product:sku'), gtin: one('product:gtin', 'product:upc', 'product:ean'), mpn: one('product:mfr_part_no') },
    images,
    offers: hasOffer ? [offer] : [],
  };
}
