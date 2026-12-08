import { describe, expect, it } from 'bun:test';

import { classifyUrl, extractCatalog, extractProducts, type PageExtraction } from '../src/index.ts';
import { currencyCode, currencyFromText } from '../src/decimal.ts';
import { parseJson } from '../src/json.ts';

const url = 'https://shop.example.com/products/a';
const ld = (value: unknown): string => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const page = (html: string, options: Parameters<typeof extractProducts>[1] = {}, at = url): PageExtraction => extractProducts({ url: at, html }, options);
const codes = (r: { diagnostics: { code: string }[] }): string[] => r.diagnostics.map((d) => d.code);
const timed = <T>(run: () => T): { value: T; ms: number } => {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
};

// Before the depth check these took from 14 s to over a minute; each must now stay well under 2 s.
describe('deeply nested markup', () => {
  const refused = (r: PageExtraction): boolean =>
    r.products.length === 0 && r.diagnostics.some((d) => d.code === 'limit_reached' && /nest deeper than 512/.test(d.message));

  it('refuses a page nested deeper than maxDomDepth', () => {
    const { value, ms } = timed(() =>
      page('<meta property="og:type" content="product"><meta property="og:title" content="Lamp">' + '<div>'.repeat(100_000) + 'x'),
    );
    expect(ms).toBeLessThan(2000);
    expect(refused(value)).toBe(true);
    expect(value.platform).toBeNull();
  });

  // Each row once slipped past a hand-written pre-scan; the parser itself now decides the depth.
  const N = 60_000;
  const rows: [string, string, boolean][] = [
    ['svg foreignObject with self-closed divs', '<svg><foreignObject>' + '<div/>'.repeat(N), true],
    ['svg desc with self-closed divs', '<svg><desc>' + '<div/>'.repeat(N), true],
    ['math mi with self-closed spans', '<math><mi>' + '<span/>'.repeat(N), true],
    ['svg title is not raw text', '<svg><title>' + '<div>'.repeat(N), true],
    ['svg style is not raw text', '<svg><style>' + '<g>'.repeat(N), true],
    ['svg script is not raw text', '<svg><script>' + '<g>'.repeat(N), true],
    ['math textarea', '<math><textarea>' + '<div>'.repeat(N), true],
    ['svg <g x=/>', '<svg>' + '<g x=/>'.repeat(N), true],
    ['stray quote in an attribute name', '<div a">' + '<div>'.repeat(N), true],
    ['stray quote in an end tag', '<div></div a=">' + '<div>'.repeat(N), true],
    ['no-break space in a tag name', '<div a></div>'.repeat(N), true],
    ['line separator in a tag name', '<b x></b>'.repeat(N), true],
    ['empty comment <!-->', '<!-->' + '<div>'.repeat(N), true],
    ['120,000 nested spans', '<span>'.repeat(120_000) + 'x', true],
    ['bogus comments </3 (no elements)', '</3 <div>'.repeat(N), false],
  ];
  for (const [name, html, deep] of rows) {
    it(`${name}: ${deep ? 'refused' : 'read'} in under 2 s`, () => {
      const product = ld({ '@type': 'Product', name: 'Lamp', sku: 'L-1' });
      const { value, ms } = timed(() => page(product + html));
      expect(ms).toBeLessThan(2000);
      expect(refused(value)).toBe(deep);
      if (!deep) expect(value.products.map((p) => p.title)).toEqual(['Lamp']);
    });
  }

  it('reads markup within the limit, including microdata deep inside it', () => {
    const html =
      '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Lamp</span>' +
      '<div>'.repeat(400) +
      '<span itemprop="sku">L-1</span>' +
      '<span itemprop="color">red</span>'.repeat(20_000);
    const { value, ms } = timed(() => page(html));
    expect(ms).toBeLessThan(2000);
    expect(value.products[0]).toMatchObject({ title: 'Lamp', identifiers: { sku: 'L-1' } });
    expect(page('<div>'.repeat(2000) + '<h1>T</h1>', { selectors: { title: 'h1' }, limits: { maxDomDepth: 5000 } }).products[0]?.title).toBe('T');
  });

  it('keeps unclosed inline tags and many itemprops within the limit fast', () => {
    const inline = timed(() => page('<b>'.repeat(400) + '<h1>T</h1>' + '<i></i>'.repeat(50_000), { selectors: { title: 'h1', description: 'b' } }));
    expect(inline.ms).toBeLessThan(2000);
    expect(inline.value.products[0]?.title).toBe('T');
    const props = timed(() => page('<div itemscope itemtype="https://schema.org/Product">' + '<span itemprop="description">x</span>'.repeat(50_000)));
    expect(props.ms).toBeLessThan(2000);
  });

  it('turns a throwing reader into a diagnostic and runs the others', () => {
    const r = page(ld({ '@type': 'Product', name: 'Lamp', sku: 'L-1' }), {
      selectors: {
        get title(): never {
          throw new Error('boom');
        },
      },
    });
    expect(r.products.map((p) => p.title)).toEqual(['Lamp']);
    expect(codes(r)).toContain('adapter_failed');
  });
});

describe('product identity', () => {
  it('does not merge unrelated products that share the page URL or "#"', () => {
    for (const shared of ['#', url]) {
      const r = page(
        ld({
          '@type': 'ItemList',
          itemListElement: [
            { '@type': 'Product', name: 'Lamp', url: shared, offers: { '@type': 'Offer', price: '10', priceCurrency: 'USD' } },
            { '@type': 'Product', name: 'Chair', url: shared, offers: { '@type': 'Offer', price: '50', priceCurrency: 'USD' } },
          ],
        }),
      );
      expect(r.products.map((p) => [p.title, p.offers[0]?.price?.amount])).toEqual([
        ['Lamp', '10'],
        ['Chair', '50'],
      ]);
      expect(r.products.every((p) => p.conflicts.length === 0)).toBe(true);
    }
  });

  it('keeps the main product apart from a related card with another platform id', () => {
    const html =
      '<script src="https://cdn.shopify.com/s/x.js"></script><script>Shopify.currency = {"active":"USD"};</script>' +
      '<script type="application/json" data-product-json>{"id":1,"handle":"lamp","title":"Lamp","variants":[{"id":11,"title":"Default Title","price":1000,"available":true}]}</script>' +
      '<div class="product-item" id="product-2"><a href="/products/chair">Chair</a><form><input name="id" value="22"></form><div class="product-inventory"><span>5 in stock</span></div></div>';
    const r = page(html, {}, 'https://shop.example.com/products/lamp');
    expect(r.products.map((p) => [p.title, p.identifiers.platform['shopifyProductId']])).toEqual([
      ['Chair', '2'],
      ['Lamp', '1'],
    ]);
    expect(r.products.every((p) => p.conflicts.length === 0)).toBe(true);
  });

  it('joins JSON-LD and microdata copies with only the page URL when titles agree', () => {
    const micro = (name: string) =>
      `<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">${name}</span><link itemprop="url" href="${url}"><div itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="price" content="10.00"><meta itemprop="priceCurrency" content="USD"></div></div>`;
    const json = ld({ '@type': 'Product', name: 'Lamp', url, offers: { '@type': 'Offer', price: '10.00', priceCurrency: 'USD' } });
    const same = page(json + micro('Lamp'));
    expect(same.products).toHaveLength(1);
    expect(same.products[0]!.methods).toEqual(['json-ld', 'microdata']);
    const different = page(json + micro('Chair'));
    expect(different.products.map((p) => p.title)).toEqual(['Lamp', 'Chair']);
    expect(codes(different)).toContain('ambiguous_candidate');
  });

  it('treats a zero-padded GTIN as the same product', () => {
    const r = page(
      ld({ '@type': 'Product', name: 'Lamp', sku: 'L-1', gtin: '0012345678905' }) +
        ld({ '@type': 'Product', name: 'Lamp', gtin12: '012345678905', offers: { '@type': 'Offer', price: '10', priceCurrency: 'USD' } }),
    );
    expect(r.products).toHaveLength(1);
    expect(r.products[0]!.conflicts.filter((c) => c.field === 'gtin')).toHaveLength(0);
  });

  it('names a variant in conflict fields by an identity either source states', () => {
    const html =
      '<script src="https://cdn.shopify.com/s/x.js"></script><script>Shopify.currency = {"active":"USD"};</script>' +
      '<script type="application/json" data-product-json>{"id":1,"handle":"a","title":"Lamp","options":["Color"],"variants":[{"id":12,"title":"Blue","option1":"Blue","price":1200,"available":false}]}</script>' +
      ld({
        '@type': 'Product',
        name: 'Lamp',
        url,
        offers: [
          { '@type': 'Offer', price: '13.00', priceCurrency: 'USD', url: `${url}?variant=12` },
          { '@type': 'Offer', price: '9.00', priceCurrency: 'USD', url: `${url}?variant=13` },
        ],
      });
    const fields = page(html).products[0]!.conflicts.map((c) => c.field);
    expect(fields).toContain('variant[12].offer.price');
    expect(fields.some((f) => f.includes('[?]'))).toBe(false);
  });
});

describe('money', () => {
  const offer = (o: object, options: Parameters<typeof extractProducts>[1] = {}) => {
    const r = page(ld({ '@type': 'Product', name: 'A', offers: { '@type': 'Offer', ...o } }), options);
    return { offer: r.products[0]!.offers[0]!, codes: codes(r) };
  };

  it('keeps a priceSpecification amount with its own currency', () => {
    expect(offer({ priceSpecification: { '@type': 'UnitPriceSpecification', price: '10.00', priceCurrency: 'EUR' } }).offer.price).toEqual({ amount: '10.00', currency: 'EUR' });
    const sale = offer({ priceCurrency: 'USD', priceSpecification: [{ '@type': 'UnitPriceSpecification', priceType: 'https://schema.org/SalePrice', price: '8.00', priceCurrency: 'EUR' }] }).offer;
    expect(sale.price).toEqual({ amount: '8.00', currency: 'EUR' });
    expect(sale.onSale).toBe(true);
  });

  it('sets taxIncluded only from a specification of the chosen price', () => {
    const other = offer({ price: '10.00', priceCurrency: 'EUR', priceSpecification: { '@type': 'PriceSpecification', price: '12.10', priceCurrency: 'EUR', valueAddedTaxIncluded: true } }).offer;
    expect(other.taxIncluded).toBeNull();
    expect(other.priceIncludingTax).toEqual({ amount: '12.10', currency: 'EUR' });
    const same = offer({ price: '12.10', priceCurrency: 'EUR', priceSpecification: { '@type': 'PriceSpecification', price: '12.10', priceCurrency: 'EUR', valueAddedTaxIncluded: true } }).offer;
    expect(same.taxIncluded).toBe(true);
  });

  it('validates currencies against ISO 4217', () => {
    expect(currencyCode('usd')).toBe('USD');
    expect(currencyCode('ABC')).toBeNull();
    expect(currencyFromText('NEW arrivals 19.99')).toBeNull();
    expect(currencyFromText('19,99 EUR')).toBe('EUR');
    expect(currencyFromText('SKU 12.00')).toBeNull();
    const bogus = page('<meta property="og:type" content="product"><meta property="product:price:amount" content="9.99"><meta property="product:price:currency" content="abc">');
    expect(bogus.products[0]!.offers[0]!.price).toEqual({ amount: '9.99', currency: null });
    expect(codes(bogus)).toContain('invalid_currency');
  });

  it('applies the fallback currency only when none was stated', () => {
    expect(offer({ price: '10', priceCurrency: 'US$' }, { currency: 'CAD' })).toMatchObject({ offer: { price: { amount: '10', currency: null } } });
    expect(offer({ price: '10', priceCurrency: 'US$' }, { currency: 'CAD' }).codes).toContain('invalid_currency');
    expect(offer({ price: '10' }, { currency: 'CAD' }).offer.price).toEqual({ amount: '10', currency: 'CAD' });
  });

  it('reads three-decimal currencies from display text', () => {
    const r = page('<h1>T</h1><span class=p>KWD 12.345</span>', { selectors: { title: 'h1', price: '.p' } });
    expect(r.products[0]!.offers[0]!.price).toEqual({ amount: '12.345', currency: 'KWD' });
    const ambiguous = page('<h1>T</h1><span class=p>1,299</span>', { selectors: { title: 'h1', price: '.p' } });
    expect(ambiguous.products[0]!.offers).toHaveLength(0);
    const usd = page('<h1>T</h1><span class=p>1,299</span>', { selectors: { title: 'h1', price: '.p' }, currency: 'USD' });
    expect(usd.products[0]!.offers[0]!.price).toEqual({ amount: '1299', currency: 'USD' });
  });

  it('reports a decimal-string price where Shopify cents are expected', () => {
    const r = extractCatalog({ format: 'shopify-product-js', url: 'https://shop.example.com/products/a.js', data: '{"id":1,"handle":"a","title":"A","variants":[{"id":2,"price":"25.00"}]}' });
    expect(r.products[0]!.variants[0]!.offers).toHaveLength(0);
    expect(codes(r)).toContain('invalid_amount');
  });

  it('reads "1,500 g" as 1500 grams', () => {
    const r = page(ld({ '@type': 'Product', name: 'Bag', weight: '1,500 g', width: '1,5 m', depth: '1.234,5 cm' }));
    expect(r.products[0]!.measurements).toMatchObject({ weight: { value: '1500', unit: 'g' }, width: { value: '1.5', unit: 'm' }, depth: null });
  });
});

describe('JSON strings', () => {
  const limits = { maxLength: 1000, maxDepth: 10, maxNodes: 100 };
  it('replaces lone surrogates and reports them', () => {
    const r = parseJson('{"a":"\\uD800x","b":"\\uD83D\\uDE00"}', limits);
    expect(r.ok && r.value).toEqual(Object.assign(Object.create(null), { a: '�x', b: '\u{1F600}' }));
    expect(r.ok && r.notes.loneSurrogates).toBe(1);
  });

  it("reads \\' as an apostrophe in lenient mode", () => {
    const r = parseJson('{"a":"Men\\\'s"}', limits);
    expect(r.ok && r.value).toEqual(Object.assign(Object.create(null), { a: "Men's" }));
    expect(r.ok && r.repaired).toBe(true);
  });

  it('drops a string with an undefined escape in lenient mode', () => {
    const r = parseJson('{"a":"\\x41","b":"ok"}', limits);
    expect(r.ok && r.value).toEqual(Object.assign(Object.create(null), { a: null, b: 'ok' }));
    expect(r.ok && r.notes.invalidEscapes).toBe(1);
    expect(parseJson('"\\x41"', limits, false).ok).toBe(false);
    const page1 = page('<script type="application/ld+json">{"@type":"Product","name":"Lamp","sku":"L\\x2D1"}</script>');
    expect(page1.products[0]).toMatchObject({ title: 'Lamp', identifiers: { sku: null } });
    expect(codes(page1)).toContain('malformed_json');
  });
});

describe('canonical URLs', () => {
  const canonical = (href: string, at = 'https://example.com/p/1') => page(`<link rel="canonical" href="${href}">`, {}, at).canonicalUrl;
  it('requires the same scheme (or an upgrade) and port', () => {
    expect(canonical('https://www.example.com/p/1')).toBe('https://www.example.com/p/1');
    expect(canonical('http://example.com/p/1')).toBeNull();
    expect(canonical('https://example.com:8443/p/1')).toBeNull();
    expect(canonical('https://example.com/p/1', 'http://example.com/p/1')).toBe('https://example.com/p/1');
  });
});

describe('ported capabilities', () => {
  it('uses a BreadcrumbList as the category of the one product', () => {
    const r = page(
      ld({ '@type': 'Product', name: 'Lamp', sku: 'L-1' }) +
        ld({
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 3, name: 'Lamp' },
            { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://shop.example.com/' },
            { '@type': 'ListItem', position: 2, item: { '@id': 'https://shop.example.com/lighting', name: 'Lighting' } },
          ],
        }),
    );
    expect(r.products[0]!.category).toEqual(['Lighting']);
  });

  const shopify = '<script src="https://cdn.shopify.com/s/x.js"></script><script>Shopify.shop = "x.myshopify.com";</script>';

  it('reads Shopify breadcrumbs, published/updated times and stated stock on collection cards', () => {
    const product =
      shopify +
      '<nav class="breadcrumb"><a href="/">Home</a><a href="/collections/lamps">Lamps</a></nav>' +
      '<script type="application/json" data-product-json>{"id":1,"handle":"a","title":"Lamp","published_at":"2026-01-02T03:04:05-05:00","updated_at":"2026-02-03T04:05:06-05:00","variants":[{"id":11,"title":"Default Title","price":1000}]}</script>';
    const p = page(product).products[0]!;
    expect(p.category).toEqual(['Lamps']);
    expect(p.facts.filter((f) => f.field.startsWith('source.')).map((f) => [f.field, f.value])).toEqual([
      ['source.published_at', '2026-01-02T03:04:05-05:00'],
      ['source.updated_at', '2026-02-03T04:05:06-05:00'],
    ]);

    const card = (id: string, variants: string[], stock: string) =>
      `<div class="product-item" id="product-${id}"><a href="/products/p${id}">Item ${id}</a><form class="variants">${variants.map((v) => `<input name="id" value="${v}">`).join('')}</form><div class="product-bottom"><div class="product-inventory"><span>${stock}</span></div></div></div>`;
    const listing = page(shopify + card('100', ['1001'], '7 in stock') + card('200', ['2001', '2002'], '3 in stock') + card('300', ['3001'], 'In stock'), {}, 'https://shop.example.com/collections/all');
    expect(listing.products).toHaveLength(1);
    expect(listing.products[0]).toMatchObject({ title: 'Item 100', identifiers: { platform: { shopifyProductId: '100' } } });
    expect(listing.products[0]!.variants[0]).toMatchObject({ identifiers: { platform: { shopifyVariantId: '1001' } }, offers: [{ stockQuantity: 7 }] });
  });

  it('reads the WooCommerce brand from product meta, not the categories', () => {
    const html =
      '<body class="woocommerce single-product"><div class="summary"><h1 class="product_title">Mug</h1>' +
      '<div class="product_meta"><span class="posted_in">Category: <a>Kitchen</a></span><span class="posted_in">Brand: <a>Clayworks</a></span></div></div></body>';
    expect(page(html, { platform: 'woocommerce' }, 'https://goods.example.net/product/mug/').products[0]).toMatchObject({ title: 'Mug', brand: 'Clayworks' });
  });

  it('reads the BigCommerce description and prices inside the product view only', () => {
    const html =
      '<div class="productView"><h1 class="productView-title">Kettle</h1><span data-product-price-without-tax>$40.00</span></div>' +
      '<div class="productView-description" id="tab-description">Boils water.</div>' +
      '<div class="card"><span data-product-price-without-tax>$5.00</span></div>';
    const p = page(html, { platform: 'bigcommerce' }, 'https://kettles.example.com/kettle/').products[0]!;
    expect(p).toMatchObject({ title: 'Kettle', description: 'Boils water.' });
    expect(p.offers[0]!.price).toEqual({ amount: '40.00', currency: null });
  });

  it('classifies Squarespace 7.0 store URLs', () => {
    expect(classifyUrl('https://s.example.com/shop/planter', 'squarespace')).toBe('product');
    expect(classifyUrl('https://s.example.com/shop', 'squarespace')).toBe('category');
    expect(classifyUrl('https://s.example.com/shop/category/pots', 'squarespace')).toBe('category');
  });
});
