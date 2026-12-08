import { describe, expect, it } from 'bun:test';

import {
  createPlatformRegistry,
  extractCatalog,
  extractProducts,
  ProductExtractError,
  toObservations,
  type PlatformAdapter,
} from '../src/index.ts';

const productsJson = JSON.stringify({
  products: [
    {
      id: 101,
      title: 'Field Notebook',
      handle: 'field-notebook',
      body_html: '<p>Hard-wearing <strong>notebook</strong>.</p>',
      vendor: 'Example Maker',
      product_type: 'Stationery',
      tags: ['paper', 'field'],
      options: [{ name: 'Color', position: 1, values: ['Black', 'Tan'] }],
      variants: [
        { id: 1001, title: 'Black', option1: 'Black', sku: 'NB-BLK', barcode: '', price: '12.50', compare_at_price: '15.00', available: true },
        { id: 1002, title: 'Tan', option1: 'Tan', sku: 'NB-TAN', price: '12.50', compare_at_price: null, available: false },
      ],
      images: [{ src: 'https://assets.example.com/field-notebook.jpg' }, { src: '' }],
    },
    {
      id: '202',
      title: 'Partial Mug',
      handle: 'partial-mug',
      tags: 'ceramic, kitchen',
      options: [{ name: 'Title', values: ['Default Title'] }],
      variants: [{ id: '2001', title: 'Default Title', option1: 'Default Title', price: '8', available: false }],
    },
    { id: 404, title: 'Missing variant array', handle: 'broken', variants: 'nope' },
  ],
});

describe('Shopify catalog JSON', () => {
  it('reads /products.json with decimal amounts and no invented currency', () => {
    const r = extractCatalog({ format: 'shopify-products-json', data: productsJson, url: 'https://catalog.example.com/collections/desk' });
    expect(r.products.map((p) => p.key)).toEqual(['shopifyProductId:101', 'shopifyProductId:202']);
    const [notebook, mug] = r.products;
    expect(notebook).toMatchObject({ title: 'Field Notebook', brand: 'Example Maker', description: 'Hard-wearing notebook .', category: ['Stationery'], url: 'https://catalog.example.com/products/field-notebook' });
    expect(notebook!.variants[0]!.offers[0]).toMatchObject({ price: { amount: '12.50', currency: null }, regularPrice: { amount: '15.00', currency: null }, onSale: true, availability: 'in_stock' });
    expect(notebook!.variants[1]!.url).toBe('https://catalog.example.com/products/field-notebook?variant=1002');
    expect(mug!.optionAxes).toEqual([]);
    expect(mug!.variants[0]!.options).toEqual([]);
    expect(r.diagnostics.map((d) => d.code)).toContain('unrecognized_record');
  });

  it('applies a caller-declared currency', () => {
    const r = extractCatalog({ format: 'shopify-products-json', data: productsJson, url: 'https://catalog.example.com/' }, { currency: 'USD' });
    expect(r.products[0]!.variants[0]!.offers[0]!.price).toEqual({ amount: '12.50', currency: 'USD' });
  });

  it('reads the Ajax .js shape in cents, including currencies without subunits', () => {
    const js = { id: 9, title: 'Tea Bowl', handle: 'tea-bowl', options: ['Title'], variants: [{ id: 91, title: 'Default Title', price: 100000, available: true }] };
    const r = extractCatalog({ format: 'shopify-product-js', data: js, url: 'https://bowls.example.test/products/tea-bowl.js' }, { currency: 'JPY' });
    expect(r.products[0]!.variants[0]!.offers[0]!.price).toEqual({ amount: '1000.00', currency: 'JPY' });
  });

  it('accepts a single /products/<handle>.json payload', () => {
    const one = JSON.stringify({ product: JSON.parse(productsJson).products[0] });
    expect(extractCatalog({ format: 'shopify-products-json', data: one, url: 'https://catalog.example.com/' }).products).toHaveLength(1);
  });
});

describe('WooCommerce Store API', () => {
  const payload = JSON.stringify([
    {
      id: 34,
      name: 'Pennant',
      slug: 'pennant',
      permalink: 'https://goods.example.net/product/pennant/',
      sku: 'PEN-1',
      description: '<p>A pennant.</p>',
      prices: { price: '1105', regular_price: '1300', sale_price: '1105', price_range: null, currency_code: 'GBP', currency_minor_unit: 2 },
      is_in_stock: true,
      low_stock_remaining: 2,
      images: [{ id: 1, src: 'https://goods.example.net/wp-content/uploads/pennant.jpg', alt: '' }],
      categories: [{ id: 5, name: 'Decor', slug: 'decor' }],
    },
    { id: 35, name: 'Yen Fan', permalink: 'https://goods.example.net/product/fan/', prices: { price: '1025', regular_price: '1025', currency_code: 'JPY', currency_minor_unit: 0 }, is_in_stock: false, low_stock_remaining: null },
  ]);

  it('converts minor units with the stated digits and keeps low-stock counts', () => {
    const r = extractCatalog({ format: 'woocommerce-store-api', data: payload, url: 'https://goods.example.net/wp-json/wc/store/v1/products' });
    const [pennant, fan] = r.products;
    expect(pennant!.offers[0]).toMatchObject({ price: { amount: '11.05', currency: 'GBP' }, regularPrice: { amount: '13.00', currency: 'GBP' }, onSale: true, stockQuantity: 2, availability: 'in_stock' });
    expect(pennant!.images[0]!.alt).toBeNull();
    expect(pennant!.category).toEqual(['Decor']);
    expect(fan!.offers[0]).toMatchObject({ price: { amount: '1025', currency: 'JPY' }, onSale: false, availability: 'out_of_stock', stockQuantity: null });
    expect(toObservations(r)).toHaveLength(2);
  });
});

describe('schema.org documents', () => {
  it('reads a supplied JSON-LD document', () => {
    const doc = { '@context': 'https://schema.org', '@graph': [{ '@type': 'Product', name: 'Rope', sku: 'R-1', offers: { '@type': 'Offer', price: '7.25', priceCurrency: 'AUD' } }] };
    const r = extractCatalog({ format: 'schema-org', data: doc, url: 'https://ropes.example.com/' });
    expect(r.products[0]!.methods).toEqual(['catalog-record']);
    expect(r.products[0]!.offers[0]!.price).toEqual({ amount: '7.25', currency: 'AUD' });
  });

  it('refuses unknown formats, bad URLs and unreadable data', () => {
    expect(() => extractCatalog({ format: 'csv' as never, data: '', url: 'https://a.example.com/' })).toThrow(ProductExtractError);
    expect(() => extractCatalog({ format: 'schema-org', data: '{', url: 'https://a.example.com/' })).toThrow('could not be read');
    expect(() => extractCatalog({ format: 'schema-org', data: '{}', url: 'ftp://a.example.com/' })).toThrow('url must be');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => extractCatalog({ format: 'schema-org', data: cyclic, url: 'https://a.example.com/' })).toThrow(ProductExtractError);
  });
});

describe('custom adapters', () => {
  const adapter: PlatformAdapter = {
    id: 'example-cart',
    name: 'Example Cart',
    detect: (page) => (page.meta('generator').some((g) => g.startsWith('ExampleCart')) ? { confidence: 0.9, evidence: ['generator meta'] } : null),
    classifyUrl: (url) => (url.pathname.startsWith('/item/') ? 'product' : null),
    extract(page, ctx) {
      const data = ctx.parseJsonAfter(page.scripts().map((s) => s.rawText()).join('\n'), 'window.__ITEM__ =', 'script:__ITEM__');
      if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
      const item = data as Record<string, unknown>;
      return [
        {
          method: 'embedded-json',
          locator: 'script:__ITEM__',
          scope: 'page',
          title: typeof item['title'] === 'string' ? item['title'] : null,
          identifiers: { platform: { exampleCartId: String(item['id']) } },
          offers: [{ price: { amount: ctx.minorUnits(item['cents'] as never, 2) ?? '', currency: 'NZD' }, availability: ctx.availability(String(item['stock'])) }],
        },
      ];
    },
  };

  it('detects, classifies and extracts with a registered adapter', () => {
    const registry = createPlatformRegistry([adapter]);
    const html = '<meta name="generator" content="ExampleCart 2"><script>window.__ITEM__ = {"id": 5, "title": "Kite", "cents": 4599, "stock": "In stock"};</script>';
    const r = extractProducts({ url: 'https://kites.example.com/item/kite', html }, { registry });
    expect(r.platform).toEqual({ id: 'example-cart', confidence: 0.9, evidence: ['generator meta'] });
    expect(r.products[0]).toMatchObject({ key: 'exampleCartId:5', title: 'Kite' });
    expect(r.products[0]!.offers[0]).toMatchObject({ price: { amount: '45.99', currency: 'NZD' }, availability: 'in_stock' });
  });

  it('survives an adapter that throws, and validates registrations', () => {
    const broken: PlatformAdapter = { id: 'broken', name: 'Broken', detect: () => ({ confidence: 1, evidence: [] }), extract: () => { throw new Error('boom'); } };
    const r = extractProducts({ url: 'https://a.example.com/', html: '<title>x</title>' }, { registry: createPlatformRegistry([broken], { includeDefaults: false }) });
    expect(r.diagnostics.map((d) => d.code)).toContain('adapter_failed');
    expect(() => createPlatformRegistry([{ ...adapter, id: 'Bad Id' }])).toThrow(ProductExtractError);
    expect(() => createPlatformRegistry([adapter, adapter])).toThrow('registered twice');
    expect(() => extractProducts({ url: 'https://a.example.com/', html: '' }, { platform: 'nope' })).toThrow('no adapter');
  });

  it('can be forced or turned off', () => {
    const html = '<script src="https://cdn.shopify.com/x.js"></script>';
    expect(extractProducts({ url: 'https://a.example.com/', html }, { platform: false }).platform).toBeNull();
    expect(extractProducts({ url: 'https://a.example.com/', html: '' }, { platform: 'opencart' }).platform?.id).toBe('opencart');
  });
});
