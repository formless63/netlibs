import type { CatalogExtraction, Offer, PageExtraction, ProductObservation } from './types.ts';

/**
 * Flattens a result to one row per offer, for storing as observations. A product or variant
 * with no offer still gives one row (price null, availability `unknown`), so its presence is
 * recorded. Rows say what the source stated; comparing them over time is the caller's job.
 */
export function toObservations(result: PageExtraction | CatalogExtraction): ProductObservation[] {
  const rows: ProductObservation[] = [];
  const row = (productKey: string, variantKey: string | null, title: string | null, url: string | null, sku: string | null, gtin: string | null, offer: Offer | null): void => {
    rows.push({
      productKey,
      variantKey,
      title,
      url: offer?.url ?? url,
      sku,
      gtin,
      price: offer?.price ?? null,
      regularPrice: offer?.regularPrice ?? null,
      onSale: offer?.onSale ?? null,
      taxIncluded: offer?.taxIncluded ?? null,
      availability: offer?.availability ?? 'unknown',
      stockQuantity: offer?.stockQuantity ?? null,
      observedAt: result.observedAt,
      methods: offer?.methods ?? [],
    });
  };
  for (const p of result.products) {
    for (const v of p.variants) {
      const title = v.title ?? p.title;
      const sku = v.identifiers.sku ?? null;
      const gtin = v.identifiers.gtin ?? null;
      if (v.offers.length === 0) row(p.key, v.key, title, v.url ?? p.url, sku, gtin, null);
      for (const o of v.offers) row(p.key, v.key, title, v.url ?? p.url, sku, gtin, o);
    }
    if (p.offers.length === 0 && p.variants.length === 0) row(p.key, null, p.title, p.url, p.identifiers.sku, p.identifiers.gtin, null);
    for (const o of p.offers) row(p.key, null, p.title, p.url, p.identifiers.sku, p.identifiers.gtin, o);
  }
  return rows;
}
