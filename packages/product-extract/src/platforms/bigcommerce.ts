import type { AdapterContext, CandidateOffer, PlatformAdapter, ProductCandidate } from '../candidate.ts';
import type { Page, PageElement } from '../dom.ts';
import { field, isObject, JsonNumber, text, type JsonValue } from '../json.ts';
import type { Money } from '../types.ts';
import { anyHost, assetHosts, breadcrumb, pathOf, score, scriptContaining } from './shared.ts';

function shown(view: PageElement, selector: string, ctx: AdapterContext): Money | null {
  const el = view.first(selector);
  const t = el?.text();
  if (!t) return null;
  const amount = ctx.amount(t);
  return amount === null ? null : { amount, currency: ctx.currency(t) };
}

/** Cornerstone theme markup: `data-product-*` attributes on the product view. */
function themeCandidate(page: Page, ctx: AdapterContext): ProductCandidate | null {
  const view = page.first('.productView');
  if (!view) return null;
  // Read inside the product view only: related-product cards repeat the same attributes.
  const withTax = shown(view, '[data-product-price-with-tax]', ctx);
  const withoutTax = shown(view, '[data-product-price-without-tax]', ctx);
  const nonSaleWith = shown(view, '[data-product-non-sale-price-with-tax]', ctx);
  const nonSaleWithout = shown(view, '[data-product-non-sale-price-without-tax]', ctx);
  const rrpWith = shown(view, '[data-product-rrp-with-tax]', ctx);
  const rrpWithout = shown(view, '[data-product-rrp-price-without-tax]', ctx);
  const taxIncluded = withTax ? true : withoutTax ? false : null;
  const regular = taxIncluded ? (nonSaleWith ?? rrpWith) : (nonSaleWithout ?? rrpWithout);
  const stockText = view.first('[data-product-stock]')?.text() ?? null;
  const offer: CandidateOffer = {
    price: withTax ?? withoutTax,
    regularPrice: regular,
    taxIncluded,
    priceIncludingTax: withTax,
    priceExcludingTax: withoutTax,
    // The theme prints the stock level only when the store shows it.
    stockQuantity: ctx.quantity(stockText),
  };
  const productId = view.first('input[name="product_id"]')?.attr('value') ?? null;
  const images = page
    .all('.productView-thumbnail-link, .productView-image [data-zoom-image], .productView-image img')
    .map((el) => el.attr('data-image-gallery-zoom-image-url') ?? el.attr('href') ?? el.attr('data-zoom-image') ?? el.attr('data-src') ?? el.attr('src'))
    .filter((u): u is string => !!u && !u.startsWith('data:'))
    .map((url) => ({ url }));
  return {
    method: 'platform-html',
    locator: '.productView',
    scope: 'page',
    title: view.first('.productView-title')?.text() ?? null,
    brand: view.first('[data-product-brand]')?.text() || view.first('.productView-brand')?.text() || null,
    description: page.first('#tab-description, .productView-description')?.text() || null,
    category: breadcrumb(page, '.breadcrumbs .breadcrumb a, nav[aria-label="Breadcrumb"] a'),
    identifiers: {
      sku: view.first('[data-product-sku]')?.text() ?? null,
      upc: view.first('[data-product-upc]')?.text() ?? null,
      platform: productId ? { bigcommerceProductId: productId } : null,
    },
    images,
    offers: offer.price || offer.stockQuantity !== null ? [offer] : [],
  };
}

/** The platform-injected `BCData` global (experimental: its keys are not publicly documented). */
function bcDataCandidate(page: Page, ctx: AdapterContext): ProductCandidate | null {
  const script = scriptContaining(page, 'BCData');
  if (!script) return null;
  const data = ctx.parseJsonAfter(script, /BCData\s*=\s*/, 'script:BCData');
  const attrs = isObject(data) ? data['product_attributes'] : undefined;
  if (!isObject(attrs)) return null;
  const priceObj = field(attrs, 'price');
  const priceOf = (key: string): Money | null => {
    const p = isObject(priceObj) ? field(priceObj, key) : undefined;
    if (!isObject(p)) return null;
    const amount = ctx.amount(field(p, 'value'));
    return amount === null ? null : { amount, currency: ctx.currency(text(field(p, 'currency'))) ?? ctx.currency(text(field(p, 'formatted'))) };
  };
  const withTax = priceOf('with_tax');
  const withoutTax = priceOf('without_tax');
  const stock: JsonValue | undefined = field(attrs, 'stock');
  const offer: CandidateOffer = {
    price: withTax ?? withoutTax,
    taxIncluded: withTax ? true : withoutTax ? false : null,
    priceIncludingTax: withTax,
    priceExcludingTax: withoutTax,
    regularPrice: withTax ? (priceOf('non_sale_price_with_tax') ?? priceOf('rrp_with_tax')) : (priceOf('non_sale_price_without_tax') ?? priceOf('rrp_without_tax')),
    // `instock` is not reliable for products with variants, so availability is not read from it.
    stockQuantity: stock instanceof JsonNumber && /^\d+$/.test(stock.source) ? Number(stock.source) : null,
  };
  const weight = field(attrs, 'weight');
  const weightValue = isObject(weight) ? ctx.amount(field(weight, 'value')) : null;
  return {
    method: 'embedded-json',
    locator: 'script:BCData',
    scope: 'page',
    identifiers: { sku: text(field(attrs, 'sku')), upc: text(field(attrs, 'upc')), mpn: text(field(attrs, 'mpn')), gtin: text(field(attrs, 'gtin')) },
    measurements: weightValue ? { weight: { value: weightValue } } : null,
    offers: offer.price ? [offer] : [],
  };
}

export const bigCommerceAdapter: PlatformAdapter = {
  id: 'bigcommerce',
  name: 'BigCommerce',
  detect(page) {
    const hosts = assetHosts(page);
    return score([
      [anyHost(hosts, 'bigcommerce.com'), 0.5, 'assets from the BigCommerce CDN'],
      [scriptContaining(page, /\bBCData\b/) !== null, 0.4, 'BCData global'],
      [scriptContaining(page, /stencilBootstrap|stencil-utils/) !== null, 0.3, 'Stencil theme scripts'],
      [page.first('[data-product-price-without-tax], [data-product-price-with-tax]') !== null, 0.3, 'Cornerstone price attributes'],
    ]);
  },
  classifyPage(page) {
    return page.first('.productView [data-product-sku], .productView input[name="product_id"]') ? 'product' : null;
  },
  classifyUrl(url) {
    const path = pathOf(url);
    if (path === '/cart.php') return 'cart';
    if (path.startsWith('/checkout')) return 'checkout';
    if (path === '/login.php' || path === '/account.php') return 'account';
    if (path === '/search.php') return 'search';
    if (path.startsWith('/blog')) return 'article';
    if (path.startsWith('/categories/') || path.startsWith('/brands')) return 'category';
    if (/^\/products\/[^/]+\.html$/.test(path)) return 'product';
    if (path === '/') return 'home';
    return null;
  },
  extract(page, ctx) {
    return [themeCandidate(page, ctx), bcDataCandidate(page, ctx)].filter((c): c is ProductCandidate => c !== null);
  },
};
