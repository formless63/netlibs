import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'bun:test';

import { detectPlatform, extractProducts, toObservations, type Product } from '../src/index.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const only = (products: Product[]): Product => {
  expect(products).toHaveLength(1);
  return products[0]!;
};

describe('Shopify', () => {
  const result = extractProducts({ url: 'https://outfitters.example.com/products/trail-lantern', html: fixture('shopify-product.html') }, { observedAt: '2026-12-08T12:00:00Z' });

  it('detects the platform and classifies the page', () => {
    expect(result.platform?.id).toBe('shopify');
    expect(result.platform?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(result.pageType).toBe('product');
    expect(result.canonicalUrl).toBe('https://outfitters.example.com/products/trail-lantern');
  });

  it('merges JSON-LD offers and the theme product JSON into one product with variants', () => {
    const p = only(result.products);
    expect(p.key).toBe('shopifyProductId:7001');
    expect(p.title).toBe('Trail Lantern');
    expect(p.brand).toBe('Example Outfitters');
    expect(p.description).toBe('A rechargeable lantern for the trail.');
    expect(p.optionAxes).toEqual([{ name: 'Color', values: ['Red', 'Blue'] }]);
    expect(p.variants.map((v) => v.key)).toEqual(['shopifyVariantId:1001', 'shopifyVariantId:1002']);
    const [red, blue] = p.variants;
    expect(red!.options).toEqual([{ name: 'Color', value: 'Red' }]);
    expect(red!.identifiers).toMatchObject({ sku: 'TL-RED', gtin: '4006381333931', ean: '4006381333931' });
    expect(red!.url).toBe('https://outfitters.example.com/products/trail-lantern?variant=1001');
    expect(red!.offers).toHaveLength(1);
    expect(red!.offers[0]).toMatchObject({ price: { amount: '24.00', currency: 'USD' }, regularPrice: { amount: '30.00', currency: 'USD' }, onSale: true, availability: 'in_stock', stockQuantity: null });
    expect(red!.offers[0]!.methods).toEqual(['json-ld', 'embedded-json']);
    expect(blue!.offers[0]).toMatchObject({ availability: 'out_of_stock', regularPrice: null, stockQuantity: null });
    expect(red!.measurements.weight).toEqual({ value: '450', unit: 'g' });
  });

  it('keeps images in source order, resolved, without duplicates', () => {
    const p = result.products[0]!;
    expect(p.images.map((i) => [i.position, i.url])).toEqual([
      [0, 'https://cdn.shopify.com/s/files/1/0000/0001/products/lantern-red.jpg'],
      [1, 'https://cdn.shopify.com/s/files/1/0000/0001/products/lantern-blue.jpg'],
    ]);
    expect(p.images.every((i) => i.license === null)).toBe(true);
  });

  it('records provenance', () => {
    const p = result.products[0]!;
    expect(p.methods).toEqual(['json-ld', 'embedded-json', 'open-graph']);
    expect(p.facts.some((f) => f.field === 'title' && f.method === 'open-graph')).toBe(true);
    expect(p.sources.map((s) => s.adapter)).toEqual(['shopify', 'shopify', 'shopify']);
  });

  it('flattens to one observation per offer', () => {
    const rows = toObservations(result);
    expect(rows.filter((r) => r.variantKey !== null)).toHaveLength(2);
    expect(rows[0]).toMatchObject({ productKey: 'shopifyProductId:7001', sku: 'TL-RED', observedAt: '2026-12-08T12:00:00Z' });
  });
});

describe('schema.org ProductGroup', () => {
  const result = extractProducts({ url: 'https://socks.example.net/socks', html: fixture('product-group.html') });
  const p = only(result.products);

  it('gathers hasVariant, isVariantOf and inProductGroupWithID variants under the group', () => {
    expect(p.title).toBe('Wool Socks');
    expect(p.identifiers.platform).toEqual({ productGroupId: 'WS-100' });
    expect(p.variants.map((v) => v.identifiers.sku)).toEqual(['WS-100-S-GRY', 'WS-100-L-GRY', 'WS-100-M-BLK']);
    expect(p.optionAxes).toEqual([
      { name: 'size', values: ['small', 'large', 'medium'] },
      { name: 'color', values: ['Grey', 'Black'] },
    ]);
  });

  it('keeps each price with its variant, offer and currency', () => {
    const [small, large, medium] = p.variants;
    expect(small!.offers[0]).toMatchObject({ price: { amount: '12.5', currency: 'EUR' }, availability: 'in_stock', stockQuantity: 14, condition: 'NewCondition' });
    expect(small!.identifiers).toMatchObject({ gtin: '0012345678905', upc: null, ean: '0012345678905' });
    expect(large!.offers[0]).toMatchObject({
      price: { amount: '13.00', currency: 'EUR' },
      regularPrice: { amount: '15.00', currency: 'EUR' },
      onSale: true,
      taxIncluded: true,
      priceIncludingTax: { amount: '13.00', currency: 'EUR' },
      availability: 'backorder',
    });
    expect(large!.measurements.weight).toEqual({ value: '0.12', unit: 'KGM' });
    expect(medium!.offers[0]!.availability).toBe('sold_out');
    expect(small!.images[0]!.url).toBe('https://socks.example.net/img/ws-grey.jpg');
  });
});

describe('WooCommerce', () => {
  it('reads a variable product: range, variations, axis labels and stated counts', () => {
    const result = extractProducts({ url: 'https://goods.example.org/product/canvas-tote/', html: fixture('woocommerce-variable.html') });
    expect(result.platform?.id).toBe('woocommerce');
    expect(result.pageType).toBe('product');
    const p = only(result.products);
    expect(p.category).toEqual(['Bags']);
    expect(p.identifiers.platform).toEqual({ wooProductId: '88' });
    expect(p.optionAxes).toEqual([{ name: 'Colour', values: ['Natural', 'Black'] }]);
    expect(p.offers[0]).toMatchObject({ lowPrice: { amount: '18.00', currency: 'EUR' }, highPrice: { amount: '22.50', currency: 'EUR' }, price: null });
    const [natural, black] = p.variants;
    expect(natural!.key).toBe('wooVariationId:89');
    expect(natural!.options).toEqual([{ name: 'Colour', value: 'Natural' }]);
    expect(natural!.offers[0]).toMatchObject({ price: { amount: '18', currency: 'EUR' }, availability: 'in_stock', stockQuantity: 5, availabilityText: '5 in stock' });
    expect(natural!.measurements).toEqual({ weight: { value: '0.4', unit: null }, width: { value: '10', unit: null }, height: { value: '38', unit: null }, depth: { value: '40', unit: null } });
    // max_qty is a purchase limit, not a stock count; "Out of stock" states no count.
    expect(black!.offers[0]).toMatchObject({ price: { amount: '19.99' }, regularPrice: { amount: '22.5' }, onSale: true, availability: 'out_of_stock', stockQuantity: null });
    expect(black!.images).toEqual([]);
    expect(result.diagnostics.some((d) => d.code === 'unsupported_url_scheme')).toBe(true);
  });

  it('reads a simple product on sale with tax-inclusive list and sale prices', () => {
    const result = extractProducts({ url: 'https://goods.example.org/product/enamel-mug/', html: fixture('woocommerce-simple.html') });
    expect(result.platform?.id).toBe('woocommerce');
    const p = only(result.products);
    expect(p.identifiers).toMatchObject({ sku: 'MUG-ENM', gtin: '9780306406157', isbn: '9780306406157', platform: { wooProductId: '42' } });
    expect(p.offers).toHaveLength(1);
    expect(p.offers[0]).toMatchObject({
      price: { amount: '999.99', currency: 'GBP' },
      regularPrice: { amount: '1250.00', currency: 'GBP' },
      onSale: true,
      taxIncluded: true,
      availability: 'in_stock',
      stockQuantity: 7,
      seller: 'Example Goods',
    });
    expect(p.offers[0]!.methods).toEqual(['json-ld', 'platform-html']);
    expect(p.conflicts).toEqual([]);
  });
});

describe('BigCommerce', () => {
  const result = extractProducts({ url: 'https://hardware.example.com/desk-clamp/', html: fixture('bigcommerce.html') });
  it('reads theme prices with and without tax, stock level and ids', () => {
    expect(result.platform?.id).toBe('bigcommerce');
    expect(result.pageType).toBe('product');
    const p = only(result.products);
    expect(p.key).toBe('bigcommerceProductId:77');
    expect(p.identifiers).toMatchObject({ sku: 'DC-200', mpn: 'FH-DC200', gtin: '036000291452', upc: '036000291452' });
    expect(p.category).toEqual(['Tools', 'Desk Clamp']);
    expect(p.offers).toHaveLength(1);
    expect(p.offers[0]).toMatchObject({
      price: { amount: '44', currency: 'USD' },
      taxIncluded: true,
      priceIncludingTax: { amount: '44', currency: 'USD' },
      priceExcludingTax: { amount: '40', currency: 'USD' },
      regularPrice: { amount: '50', currency: 'USD' },
      onSale: true,
      stockQuantity: 12,
      availability: 'in_stock',
    });
    expect(p.measurements.weight).toEqual({ value: '1.25', unit: null });
    expect(p.images.length).toBeGreaterThanOrEqual(2);
  });
});

describe('OpenCart', () => {
  it('reads 3.0 markup: special price, ex-tax line and a displayed stock count', () => {
    const result = extractProducts({ url: 'https://cables.example.co.uk/index.php?route=product/product&product_id=50', html: fixture('opencart3.html') });
    expect(result.platform?.id).toBe('opencart');
    expect(result.pageType).toBe('product');
    const p = only(result.products);
    expect(p).toMatchObject({ title: 'Signal Cable', brand: 'Fictional Cables', description: 'Shielded signal cable, 2 m.', category: ['Cables', 'Signal Cable'] });
    expect(p.identifiers).toMatchObject({ sku: 'SC-2M', platform: { opencartProductId: '50' } });
    expect(p.offers[0]).toMatchObject({
      price: { amount: '18.00', currency: 'GBP' },
      regularPrice: { amount: '24.00', currency: 'GBP' },
      onSale: true,
      taxIncluded: true,
      priceExcludingTax: { amount: '15.00', currency: 'GBP' },
      stockQuantity: 7,
      availability: 'in_stock',
    });
    expect(p.images.map((i) => i.url)).toEqual([
      'https://cables.example.co.uk/image/cache/catalog/signal-cable-800x800.jpg',
      'https://cables.example.co.uk/image/cache/catalog/signal-cable-end-800x800.jpg',
    ]);
  });

  it('reads 4.0 markup without inventing a count', () => {
    const result = extractProducts({ url: 'https://cables.example.co.uk/index.php?route=product/product&product_id=51', html: fixture('opencart4.html') });
    expect(result.platform?.id).toBe('opencart');
    const p = only(result.products);
    expect(p.offers[0]).toMatchObject({ price: { amount: '60.00', currency: 'GBP' }, taxIncluded: null, availability: 'preorder', stockQuantity: null });
    expect(p.identifiers.platform).toEqual({ opencartProductId: '51' });
  });
});

describe('hosted builders', () => {
  it('Wix: reads PascalCase Offers and image objects', () => {
    const result = extractProducts({ url: 'https://www.retro.example.com/product-page/scaler-board', html: fixture('wix.html') });
    expect(result.platform?.id).toBe('wix');
    expect(result.pageType).toBe('product');
    const p = only(result.products);
    expect(p.offers[0]).toMatchObject({ price: { amount: '349.99', currency: 'CAD' }, availability: 'preorder', seller: 'Fictional Retro' });
    expect(p.images.map((i) => i.alt)).toEqual(['Front', null]);
  });

  it('Squarespace: reads microdata, keeps a nested unrelated product separate, merges Open Graph by title', () => {
    const result = extractProducts({ url: 'https://studio.example.com/shop/p/ceramic-planter', html: fixture('squarespace-microdata.html') });
    expect(result.platform?.id).toBe('squarespace');
    expect(result.products.map((p) => p.identifiers.sku)).toEqual(['CP-001', 'CP-002']);
    const planter = result.products[0]!;
    expect(planter).toMatchObject({ title: 'Ceramic Planter', brand: 'Fictional Studio', description: 'Hand-thrown planter.' });
    expect(planter.offers[0]).toMatchObject({ price: { amount: '45.00', currency: 'USD' }, availability: 'in_stock' });
    expect(planter.methods).toEqual(['microdata', 'open-graph']);
    expect(planter.conflicts.map((c) => c.field)).toEqual(['title']);
    expect(result.pageType).toBe('product');
  });
});

describe('generic JSON-LD', () => {
  it('reads a listing graph as separate products and classifies it as a category', () => {
    const result = extractProducts({ url: 'https://lamps.example.com/lamps', html: fixture('listing-graph.html') });
    expect(result.platform).toBeNull();
    expect(result.pageType).toBe('category');
    expect(result.products.map((p) => [p.title, p.brand, p.offers[0]?.price?.amount])).toEqual([
      ['Floor Lamp', 'Fictional Lamps', '120.00'],
      ['Wall Lamp', null, '80.00'],
      ['Desk Lamp', 'Fictional Lamps', '45.00'],
    ]);
    expect(result.products[1]!.url).toBe('https://lamps.example.com/lamps/wall');
  });

  it('detects nothing on a plain page', () => {
    expect(detectPlatform({ url: 'https://plain.example.com/', html: '<p>hello</p>' })).toBeNull();
  });
});
