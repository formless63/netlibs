import type { AdapterContext, CandidateOffer, CandidateVariant, PlatformAdapter, ProductCandidate } from '../candidate.ts';
import type { Page, PageElement } from '../dom.ts';
import { field, isObject, text, type JsonObject } from '../json.ts';
import type { Money, OptionAxis } from '../types.ts';
import { stripTags } from '../values.ts';
import { anyHost, assetHosts, breadcrumb, pathOf, score } from './shared.ts';

function bodyClasses(page: Page): string[] {
  return (page.first('body')?.attr('class') ?? '').split(/\s+/).filter(Boolean);
}

/** "attribute_pa_color" → the label shown next to its select, else "color". */
function axisName(page: Page, key: string): string {
  const slug = key.replace(/^attribute_/, '');
  const label = page.first(`table.variations label[for="${slug.replace(/"/g, '')}"]`)?.text();
  if (label) return label.replace(/:$/, '').trim();
  return slug.replace(/^pa_/, '').replace(/[-_]+/g, ' ');
}

/** The visible option text for a slug value, when the select lists it. */
function optionLabel(page: Page, key: string, value: string): string {
  for (const opt of page.all(`select[name="${key.replace(/"/g, '')}"] option`)) {
    if (opt.attr('value') === value) return opt.text() || value;
  }
  return value;
}

function amountIn(el: PageElement | null, ctx: AdapterContext): Money | null {
  if (!el) return null;
  const t = el.text();
  const amount = ctx.amount(t);
  if (amount === null) return null;
  return { amount, currency: ctx.currency(el.first('.woocommerce-Price-currencySymbol')?.text() ?? t) };
}

function priceBox(box: PageElement | null, ctx: AdapterContext): CandidateOffer {
  if (!box) return {};
  const sale = amountIn(box.first('ins .woocommerce-Price-amount'), ctx);
  const regular = amountIn(box.first('del .woocommerce-Price-amount'), ctx);
  if (sale) return { price: sale, regularPrice: regular, onSale: regular ? null : true };
  const amounts = box.all('.woocommerce-Price-amount').map((el) => amountIn(el, ctx)).filter((m): m is Money => m !== null);
  // Variable products show a range: "$10.00 – $20.00".
  if (amounts.length === 2) return { lowPrice: amounts[0], highPrice: amounts[1] };
  return amounts.length === 1 ? { price: amounts[0] } : {};
}

/** `currency` is the one the page's own price markup states, if any; variation JSON has none. */
function variations(page: Page, form: PageElement, ctx: AdapterContext, currency: string | null): CandidateVariant[] {
  const raw = form.attr('data-product_variations');
  // Above the store's variation threshold (30 by default) WooCommerce writes `false` and loads them by AJAX.
  if (!raw || raw.trim() === 'false') return [];
  const parsed = ctx.parseJson(raw, 'form.variations_form[data-product_variations]');
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isObject).slice(0, ctx.limits.maxVariants).map((v: JsonObject) => {
    const id = text(field(v, 'variation_id'));
    const attrs = field(v, 'attributes');
    const options = isObject(attrs)
      ? Object.keys(attrs).flatMap((key) => {
          const value = text(attrs[key]);
          // An empty value means "any" for that attribute.
          return value ? [{ name: axisName(page, key), value: optionLabel(page, key, value) }] : [];
        })
      : [];
    const price = ctx.amount(field(v, 'display_price'));
    const regular = ctx.amount(field(v, 'display_regular_price'));
    const inStock = field(v, 'is_in_stock');
    const html = text(field(v, 'availability_html'));
    const availabilityText = html === null ? null : stripTags(html).replace(/\s+/g, ' ').trim() || null;
    const image = field(v, 'image');
    const imageUrl = isObject(image) ? (text(field(image, 'full_src')) ?? text(field(image, 'src'))) : null;
    const dims = field(v, 'dimensions');
    const dim = (k: string) => {
      const value = isObject(dims) ? ctx.amount(field(dims, k)) : null;
      return value === null ? null : { value };
    };
    const weight = ctx.amount(field(v, 'weight'));
    const offer: CandidateOffer = {
      price: price === null ? null : { amount: price, currency },
      regularPrice: regular === null ? null : { amount: regular, currency },
      availability: inStock === true ? (ctx.availability(availabilityText) === 'backorder' ? 'backorder' : 'in_stock') : inStock === false ? 'out_of_stock' : null,
      availabilityText,
      stockQuantity: ctx.quantity(availabilityText),
    };
    return {
      id,
      options,
      identifiers: { sku: text(field(v, 'sku')), platform: id ? { wooVariationId: id } : null },
      offers: [offer],
      images: imageUrl ? [{ url: imageUrl, alt: isObject(image) ? text(field(image, 'alt')) : null }] : [],
      measurements: { weight: weight === null ? null : { value: weight }, width: dim('width'), height: dim('height'), depth: dim('length') },
    };
  });
}

/**
 * The brand in `.product_meta`: core Brands (9.6+) and the Brands extension print
 * "Brand: <a>Name</a>" in a `.posted_in` span; some themes use a `.brand` element. Category and
 * tag spans share the `.posted_in` class, so only a span labelled "Brand" counts.
 */
function brandOf(page: Page): string | null {
  for (const el of page.all('.product_meta .brand, .product_meta .posted_in').slice(0, 10)) {
    const t = el.text();
    const labelled = /^brands?\s*:/i.test(t);
    if (!labelled && !el.is('.brand')) continue;
    const links = el.all('a').map((a) => a.text()).filter(Boolean);
    const name = links.length === 1 ? links[0]! : links.length === 0 ? t.replace(/^brands?\s*:\s*/i, '').trim() : null;
    if (name) return name;
  }
  return null;
}

export const wooCommerceAdapter: PlatformAdapter = {
  id: 'woocommerce',
  name: 'WooCommerce',
  detect(page) {
    const classes = bodyClasses(page);
    const hosts = assetHosts(page);
    const assets = page.all('script[src*="/plugins/woocommerce/"], link[href*="/plugins/woocommerce/"]').length > 0;
    return score([
      [classes.includes('woocommerce') || classes.includes('woocommerce-page'), 0.5, 'woocommerce body class'],
      [page.meta('generator').some((g) => /woocommerce/i.test(g)), 0.5, 'WooCommerce generator meta'],
      [assets, 0.4, 'WooCommerce plugin assets'],
      [page.first('.woocommerce-Price-amount') !== null, 0.2, 'WooCommerce price markup'],
      [anyHost(hosts, 'woocommerce.com'), 0.1, 'assets from woocommerce.com'],
    ]);
  },
  classifyPage(page) {
    const c = bodyClasses(page);
    if (c.includes('single-product')) return 'product';
    if (c.includes('tax-product_cat') || c.includes('tax-product_tag') || c.includes('post-type-archive-product')) return 'category';
    if (c.includes('woocommerce-cart')) return 'cart';
    if (c.includes('woocommerce-checkout')) return 'checkout';
    if (c.includes('woocommerce-account')) return 'account';
    return null;
  },
  classifyUrl(url) {
    const path = pathOf(url);
    if (url.searchParams.get('post_type') === 'product' && url.searchParams.has('s')) return 'search';
    if (/^\/product\/[^/]+$/.test(path)) return 'product';
    if (path.startsWith('/product-category/') || path.startsWith('/product-tag/') || path === '/shop') return 'category';
    if (path === '/cart') return 'cart';
    if (path === '/checkout' || path.startsWith('/checkout/')) return 'checkout';
    if (path.startsWith('/my-account')) return 'account';
    if (path === '/') return 'home';
    return null;
  },
  extract(page, ctx): ProductCandidate[] {
    const summary = page.first('.summary, .entry-summary');
    const form = page.first('form.variations_form');
    if (!summary && !form) return [];
    const offer = priceBox(summary?.first('.price') ?? null, ctx);
    const stock = summary?.first('.stock') ?? null;
    if (stock) {
      const t = stock.text();
      const cls = stock.attr('class') ?? '';
      const fromText = ctx.availability(t);
      offer.availabilityText = t || null;
      offer.availability =
        fromText !== 'unknown' ? fromText : /\bout-of-stock\b/.test(cls) ? 'out_of_stock' : /\bavailable-on-backorder\b/.test(cls) ? 'backorder' : /\bin-stock\b/.test(cls) ? 'in_stock' : 'unknown';
      offer.stockQuantity = ctx.quantity(t);
    }
    const productId =
      form?.attr('data-product_id') ?? page.first('form.cart [name="add-to-cart"]')?.attr('value') ?? page.first('button[name="add-to-cart"]')?.attr('value') ?? null;
    const shownCurrency = offer.price?.currency ?? offer.lowPrice?.currency ?? null;
    const variants = form ? variations(page, form, ctx, shownCurrency) : [];
    const axes: OptionAxis[] = page.all('table.variations select').map((sel) => {
      const key = sel.attr('name') ?? sel.attr('id') ?? '';
      return {
        name: axisName(page, key),
        values: sel
          .all('option')
          .filter((o) => (o.attr('value') ?? '') !== '')
          .map((o) => o.text()),
      };
    });
    const images = page
      .all('.woocommerce-product-gallery__image')
      .map((el) => el.first('a[href]')?.attr('href') ?? el.first('img')?.attr('data-large_image') ?? el.first('img')?.attr('src') ?? null)
      .filter((u): u is string => u !== null)
      .map((url) => ({ url }));
    const description = summary?.first('.woocommerce-product-details__short-description')?.text() ?? page.first('#tab-description')?.text() ?? null;
    const hasOffer = Object.keys(offer).length > 0;
    return [
      {
        method: 'platform-html',
        locator: summary ? '.summary' : 'form.variations_form',
        scope: 'page',
        title: summary?.first('.product_title')?.text() ?? page.first('h1.product_title')?.text() ?? null,
        description,
        category: breadcrumb(page, 'nav.woocommerce-breadcrumb a'),
        brand: brandOf(page),
        identifiers: { sku: page.first('.product_meta .sku')?.text() ?? null, platform: productId ? { wooProductId: productId } : null },
        images,
        optionAxes: axes.filter((a) => a.values.length > 0),
        variants,
        offers: hasOffer ? [offer] : [],
      },
    ];
  },
};
