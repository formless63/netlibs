import type { CandidateOffer, PlatformAdapter, ProductCandidate } from '../candidate.ts';
import type { Money } from '../types.ts';
import { breadcrumb, pathOf, score } from './shared.ts';

/** English labels of the default theme's info list (OpenCart 3.0 and 4.0). Other languages fall back to structured data. */
const LABELS = {
  brand: /^brand:\s*/i,
  code: /^product code:\s*/i,
  availability: /^availability:\s*/i,
  exTax: /^ex tax:\s*/i,
};

export const openCartAdapter: PlatformAdapter = {
  id: 'opencart',
  name: 'OpenCart',
  detect(page) {
    return score([
      [page.all('script[src*="catalog/view/"], link[href*="catalog/view/"]').length > 0, 0.5, 'catalog/view theme assets'],
      [page.first('a[href*="index.php?route="], form[action*="index.php?route="]') !== null, 0.4, 'index.php?route= links'],
      [page.first('#button-cart') !== null && page.first('input[name="product_id"]') !== null, 0.2, 'product form with #button-cart'],
    ]);
  },
  classifyPage(page) {
    return page.first('#product input[name="product_id"], #form-product input[name="product_id"]') ? 'product' : null;
  },
  classifyUrl(url) {
    const route = url.searchParams.get('route');
    if (route) {
      const r = route.toLowerCase().replace(/\|/g, '.');
      if (r === 'product/product') return 'product';
      if (r === 'product/category' || r === 'product/manufacturer.info' || r === 'product/manufacturer/info' || r === 'product/special') return 'category';
      if (r === 'product/search') return 'search';
      if (r === 'checkout/cart') return 'cart';
      if (r.startsWith('checkout/')) return 'checkout';
      if (r.startsWith('account/')) return 'account';
      if (r.startsWith('information/')) return 'other';
      if (r === 'common/home') return 'home';
      return null;
    }
    return pathOf(url) === '/' ? 'home' : null;
  },
  extract(page, ctx): ProductCandidate[] {
    const form = page.first('#product') ?? page.first('#form-product');
    if (!form || !form.first('input[name="product_id"]')) return [];
    const column = form.parent();
    if (!column) return [];
    const lines = column.all('ul.list-unstyled li').map((li) => li.text());
    const line = (label: RegExp): string | null => {
      const hit = lines.find((l) => label.test(l));
      return hit ? hit.replace(label, '').trim() || null : null;
    };
    const money = (t: string | null | undefined): Money | null => {
      if (!t) return null;
      const amount = ctx.amount(t);
      return amount === null ? null : { amount, currency: ctx.currency(t) };
    };
    // 4.x: .price-new / .price-old. 3.0: <h2> price, struck-through old price.
    const priceNew = column.first('.price-new')?.text() ?? column.first('ul.list-unstyled h2')?.text() ?? null;
    const priceOld = column.first('.price-old')?.text() ?? column.first('ul.list-unstyled span[style*="line-through"]')?.text() ?? null;
    const price = money(priceNew);
    const exTax = money(line(LABELS.exTax));
    const availabilityText = line(LABELS.availability);
    const quantity = ctx.quantity(availabilityText);
    const offer: CandidateOffer = {
      price,
      regularPrice: money(priceOld),
      // The "Ex Tax" line appears only when taxes are on, and then the main price includes tax.
      taxIncluded: exTax ? true : null,
      priceIncludingTax: exTax ? price : null,
      priceExcludingTax: exTax,
      availabilityText,
      availability: quantity !== null && quantity > 0 ? 'in_stock' : ctx.availability(availabilityText),
      stockQuantity: quantity,
    };
    const productId = form.first('input[name="product_id"]')?.attr('value') ?? null;
    const images = page
      .all('ul.thumbnails a[href], .magnific-popup a[href], #product-images a[href]')
      .map((a) => a.attr('href'))
      .filter((u): u is string => !!u && !u.startsWith('#'))
      .map((url) => ({ url }));
    return [
      {
        method: 'platform-html',
        locator: form.attr('id') === 'product' ? '#product' : '#form-product',
        scope: 'page',
        title: column.first('h1')?.text() ?? null,
        brand: line(LABELS.brand),
        description: page.first('#tab-description')?.text() ?? null,
        category: breadcrumb(page, 'ul.breadcrumb li a'),
        identifiers: { sku: line(LABELS.code), platform: productId ? { opencartProductId: productId } : null },
        images,
        offers: offer.price || availabilityText ? [offer] : [],
      },
    ];
  },
};
