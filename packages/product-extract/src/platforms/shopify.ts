import type { AdapterContext, CandidateOffer, CandidateVariant, PlatformAdapter, ProductCandidate } from '../candidate.ts';
import type { Page } from '../dom.ts';
import { asList, field, isObject, JsonNumber, text, type JsonObject, type JsonValue } from '../json.ts';
import type { ExtractionMethod, OptionAxis } from '../types.ts';
import { stripTags } from '../values.ts';
import { anyHost, assetHosts, pathOf, score, scriptContaining } from './shared.ts';

export interface ShopifyProductOptions {
  /**
   * `cents`: amounts are integers ×100, as in `{{ product | json }}`, the Ajax `/products/<handle>.js`
   * response and theme JSON (Shopify documents ×100 even for currencies without subunits).
   * `decimal`: amounts are decimal strings, as in the storefront `/products.json` listing.
   */
  amounts: 'cents' | 'decimal';
  /** Storefront origin for building product and variant URLs. */
  origin: string | null;
  currency: string | null;
  method: ExtractionMethod;
  scope: 'page' | 'item';
  locator: string;
}

function amountOf(v: JsonValue | undefined, ctx: AdapterContext, mode: 'cents' | 'decimal'): string | null {
  if (v === undefined || v === null) return null;
  return mode === 'cents' ? ctx.minorUnits(v, 2) : ctx.amount(v);
}

/** Shopify's product JSON (Liquid `product | json`, Ajax `.js`, or one entry of `/products.json`). */
export function shopifyProduct(p: JsonObject, ctx: AdapterContext, o: ShopifyProductOptions): ProductCandidate {
  const handle = text(field(p, 'handle'));
  const productUrl = o.origin && handle ? `${o.origin}/products/${encodeURIComponent(handle)}` : text(field(p, 'url'));
  const optionNames: string[] = asList(field(p, 'options'))
    .map((opt) => (isObject(opt) ? text(field(opt, 'name')) : text(opt)))
    .filter((n): n is string => n !== null);
  const money = (v: JsonValue | undefined) => {
    const amount = amountOf(v, ctx, o.amounts);
    return amount === null ? null : { amount, currency: o.currency };
  };
  const images = asList(field(p, 'images')).map((img) => (isObject(img) ? text(field(img, 'src')) : text(img)));
  const variantsRaw = asList(field(p, 'variants')).filter(isObject);
  const variants: CandidateVariant[] = variantsRaw.slice(0, ctx.limits.maxVariants).map((v) => {
    const id = text(field(v, 'id'));
    const values = [text(field(v, 'option1')), text(field(v, 'option2')), text(field(v, 'option3'))];
    const options = optionNames.flatMap((name, i) => (values[i] ? [{ name, value: values[i]! }] : []));
    const price = money(field(v, 'price'));
    const compare = money(field(v, 'compare_at_price'));
    const available = field(v, 'available');
    const qty = field(v, 'inventory_quantity');
    const offer: CandidateOffer = {
      price,
      // Shopify reports 0 or null when there is no compare-at price.
      regularPrice: compare && compare.amount !== '0' && !/^0\.0+$/.test(compare.amount) ? compare : null,
      availability: available === true ? 'in_stock' : available === false ? 'out_of_stock' : null,
      stockQuantity: qty instanceof JsonNumber && /^\d+$/.test(qty.source) ? Number(qty.source) : null,
    };
    const featured = field(v, 'featured_image');
    const image = isObject(featured) ? text(field(featured, 'src')) : null;
    const grams = field(v, 'grams');
    return {
      id,
      title: text(field(v, 'title')) ?? text(field(v, 'public_title')) ?? text(field(v, 'name')),
      url: productUrl && id ? `${productUrl}?variant=${encodeURIComponent(id)}` : null,
      options,
      identifiers: { sku: text(field(v, 'sku')), gtin: text(field(v, 'barcode')), platform: id ? { shopifyVariantId: id } : null },
      offers: [offer],
      images: image ? [{ url: image }] : [],
      measurements: grams instanceof JsonNumber && text(grams) !== '0' ? { weight: { value: grams.source, unit: 'g' } } : null,
    };
  });
  if (variantsRaw.length > ctx.limits.maxVariants) ctx.diagnostic('limit_reached', `kept ${ctx.limits.maxVariants} of ${variantsRaw.length} variants`, o.locator);
  const optionAxes: OptionAxis[] = optionNames.map((name) => ({
    name,
    values: [...new Set(variants.flatMap((v) => (v.options ?? []).filter((x) => x.name === name).map((x) => x.value)))],
  }));
  // A single "Default Title" variant is Shopify's way of saying the product has no options.
  const trivial = variants.length === 1 && optionNames.length === 1 && /^default title$/i.test(variants[0]!.title ?? '');
  const id = text(field(p, 'id'));
  const body = text(field(p, 'body_html')) ?? text(field(p, 'description'));
  const tags = field(p, 'tags');
  const tagList = Array.isArray(tags) ? tags.map(text).filter((t): t is string => t !== null) : (text(tags) ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  return {
    method: o.method,
    locator: o.locator,
    scope: o.scope,
    title: text(field(p, 'title')),
    description: body === null ? null : stripTags(body),
    brand: text(field(p, 'vendor')),
    category: text(field(p, 'product_type')) ? [text(field(p, 'product_type'))!] : null,
    url: productUrl,
    identifiers: { platform: { ...(id ? { shopifyProductId: id } : {}), ...(handle ? { shopifyHandle: handle } : {}) } },
    images: images.filter((u): u is string => u !== null).map((url) => ({ url })),
    optionAxes: trivial ? [] : optionAxes,
    attributes: tagList.slice(0, 50).map((value) => ({ name: 'tag', value })),
    variants: trivial ? variants.map((v) => ({ ...v, options: [] })) : variants,
  };
}

function storefrontCurrency(page: Page, ctx: AdapterContext): string | null {
  const script = scriptContaining(page, 'Shopify.currency');
  if (script) {
    const v = ctx.parseJsonAfter(script, /Shopify\.currency\s*=\s*/, 'script:Shopify.currency');
    if (isObject(v)) {
      const c = ctx.currency(text(field(v, 'active')));
      if (c) return c;
    }
  }
  return ctx.currency(page.meta('og:price:currency')[0] ?? null);
}

const looksLikeProduct = (v: JsonValue | null): v is JsonObject =>
  isObject(v) && Array.isArray(v['variants']) && (text(v['handle']) !== null || text(v['title']) !== null);

export const shopifyAdapter: PlatformAdapter = {
  id: 'shopify',
  name: 'Shopify',
  detect(page) {
    const hosts = assetHosts(page);
    return score([
      [anyHost(hosts, 'cdn.shopify.com') || anyHost(hosts, 'myshopify.com'), 0.5, 'assets from the Shopify CDN'],
      [scriptContaining(page, /\bShopify\.(shop|theme|routes)\b|ShopifyAnalytics/) !== null, 0.4, 'Shopify storefront globals'],
      [page.meta('shopify-checkout-api-token').length > 0 || page.meta('shopify-digital-wallet').length > 0, 0.4, 'Shopify meta tags'],
    ]);
  },
  classifyUrl(url) {
    const path = pathOf(url);
    if (/^\/(collections\/[^/]+\/)?products\/[^/]+$/.test(path)) return 'product';
    if (path === '/collections' || path.startsWith('/collections/') || path === '/products') return 'category';
    if (path === '/search') return 'search';
    if (path === '/cart') return 'cart';
    if (path.startsWith('/checkout')) return 'checkout';
    if (path.startsWith('/account')) return 'account';
    if (path.startsWith('/blogs/')) return 'article';
    if (path.startsWith('/pages/') || path.startsWith('/policies/')) return 'other';
    if (path === '/') return 'home';
    return null;
  },
  extract(page, ctx) {
    const currency = storefrontCurrency(page, ctx);
    const origin = new URL(page.url).origin;
    const base = { amounts: 'cents' as const, origin, currency, method: 'embedded-json' as const, scope: 'page' as const };
    // Theme product JSON: `<script type="application/json" data-product-json>` and similar.
    let variantsOnly: JsonValue[] | null = null;
    const scripts = page.scripts('application/json').slice(0, 50);
    for (const [i, el] of scripts.entries()) {
      const raw = el.rawText();
      const hinted = el.attr('data-product-json') !== null || /^ProductJson/i.test(el.attr('id') ?? '');
      if (!hinted && !(raw.includes('"variants"') && raw.includes('"price"')) && !(raw.trimStart().startsWith('[') && raw.includes('"option1"'))) continue;
      const v = ctx.parseJson(raw, `script[application/json][${i}]`);
      if (looksLikeProduct(v)) return [shopifyProduct(v, ctx, { ...base, locator: `script[application/json][${i}]` })];
      if (Array.isArray(v) && v.some((x) => isObject(x) && text(x['id']) !== null && x['price'] !== undefined)) variantsOnly ??= v;
    }
    // Variant pickers that embed only the variant list.
    if (variantsOnly) {
      return [shopifyProduct(Object.assign(Object.create(null) as JsonObject, { variants: variantsOnly }), ctx, { ...base, locator: 'variant-picker json' })];
    }
    // Analytics globals: `var meta = {"product": {...}}`.
    const analytics = scriptContaining(page, 'ShopifyAnalytics');
    if (analytics) {
      const meta = ctx.parseJsonAfter(analytics, /var meta\s*=\s*/, 'script:ShopifyAnalytics.meta');
      const product = isObject(meta) ? meta['product'] : undefined;
      if (isObject(product) && Array.isArray(product['variants'])) {
        const shaped = Object.assign(Object.create(null) as JsonObject, product, {
          variants: product['variants'].filter(isObject).map((v) => Object.assign(Object.create(null) as JsonObject, v, { title: v['public_title'] ?? v['name'] ?? null })),
        });
        return [shopifyProduct(shaped, ctx, { ...base, locator: 'script:ShopifyAnalytics.meta' })];
      }
    }
    return [];
  },
};
