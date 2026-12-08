import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'bun:test';

import { classifyUrl, extractProducts, hostMatches, JsonNumber, ProductExtractError } from '../src/index.ts';
import { decimalFromMinorUnits, decimalFromNumberText, decimalFromPriceText } from '../src/decimal.ts';
import { parseJson, sliceBalanced } from '../src/json.ts';
import { resolveUrl } from '../src/url.ts';
import { readGtin, readIsbn, statedQuantity } from '../src/values.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const ld = (value: unknown): string => `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const page = (html: string, url = 'https://shop.example.com/products/x') => extractProducts({ url, html });

describe('malformed and hostile structured data', () => {
  const result = page(fixture('malformed.html'));
  const codes = result.diagnostics.map((d) => d.code);

  it('repairs common JSON mistakes and skips what cannot be read', () => {
    expect(result.products.map((p) => p.title)).toEqual(['Brass Hinge pair', 'Prototype Test']);
    expect(codes).toContain('json_repaired');
    expect(codes).toContain('malformed_json');
  });

  it('refuses unsupported URL schemes and credentials, resolves relative and protocol-relative URLs', () => {
    const hinge = result.products[0]!;
    expect(hinge.images.map((i) => i.url)).toEqual(['https://shop.example.com/img/hinge.jpg', 'https://cdn.example.net/hinge-2.jpg']);
    expect(hinge.offers[0]?.url ?? null).toBeNull();
    expect(codes).toContain('unsupported_url_scheme');
    expect(codes).toContain('invalid_url');
  });

  it('drops negative amounts and invalid currencies instead of guessing', () => {
    const offer = result.products[0]!.offers[0]!;
    expect(offer.price).toBeNull();
    expect(offer.availability).toBe('unknown');
    expect(offer.availabilityText).toBe('maybe');
  });

  it('keeps an identifier with a bad check digit but does not derive EAN from it', () => {
    expect(result.products[0]!.identifiers).toMatchObject({ gtin: '4006381333932', ean: null });
    expect(codes).toContain('invalid_gtin');
  });

  it('treats __proto__ and constructor keys as data', () => {
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('ignores a canonical URL on another site', () => {
    expect(result.canonicalUrl).toBeNull();
    expect(codes).toContain('cross_host_url');
  });
});

describe('bounds', () => {
  it('refuses oversized HTML and bad page URLs', () => {
    expect(() => extractProducts({ url: 'https://a.example.com/', html: 'x'.repeat(101) }, { limits: { maxHtmlLength: 100 } })).toThrow(ProductExtractError);
    expect(() => extractProducts({ url: 'javascript:alert(1)', html: '' })).toThrow('url must be');
    expect(() => extractProducts({ url: 'https://u:p@a.example.com/', html: '' })).toThrow(ProductExtractError);
    expect(() => extractProducts({ url: 'https://a.example.com/', html: '' }, { limits: { maxProducts: 0 } })).toThrow('limits.maxProducts');
    expect(() => extractProducts({ url: 'https://a.example.com/', html: '' }, { currency: 'dollars' })).toThrow('currency');
  });

  it('survives deeply nested JSON without recursion errors', () => {
    const deep = '['.repeat(100_000) + ']'.repeat(100_000);
    const result = page(`<script type="application/ld+json">${deep}</script>`);
    expect(result.products).toEqual([]);
    expect(result.diagnostics.map((d) => d.code)).toContain('limit_reached');
  });

  it('caps JSON-LD blocks, products, variants, images and diagnostics', () => {
    const products = Array.from({ length: 30 }, (_, i) => ({ '@type': 'Product', name: `P${i}`, sku: `S${i}` }));
    const r1 = page(products.map(ld).join(''), 'https://a.example.com/c', );
    expect(r1.products).toHaveLength(30);
    const r2 = extractProducts({ url: 'https://a.example.com/c', html: products.map(ld).join('') }, { limits: { maxJsonLdBlocks: 5, maxProducts: 3 } });
    expect(r2.products).toHaveLength(3);
    expect(r2.diagnostics.filter((d) => d.code === 'limit_reached')).toHaveLength(2);

    const group = { '@type': 'ProductGroup', name: 'G', hasVariant: Array.from({ length: 20 }, (_, i) => ({ '@type': 'Product', sku: `V${i}`, image: Array.from({ length: 20 }, (_, j) => `/i/${i}-${j}.jpg`) })) };
    const r3 = extractProducts({ url: 'https://a.example.com/g', html: ld(group) }, { limits: { maxVariants: 4, maxImages: 2, maxDiagnostics: 3 } });
    expect(r3.products[0]!.variants).toHaveLength(4);
    expect(r3.products[0]!.variants.every((v) => v.images.length <= 2)).toBe(true);
    expect(r3.diagnostics.length).toBeLessThanOrEqual(3);
  });

  it('caps text lengths', () => {
    const r = extractProducts({ url: 'https://a.example.com/p', html: ld({ '@type': 'Product', name: 'n'.repeat(5000), description: 'd'.repeat(50_000) }) });
    expect(r.products[0]!.title).toHaveLength(1000);
    expect(r.products[0]!.description).toHaveLength(20_000);
  });

  it('never executes page scripts', () => {
    const marker = '__productExtractRan';
    page(`<script>globalThis.${marker} = true</script><img src=x onerror="globalThis.${marker}=true">${ld({ '@type': 'Product', name: 'Safe' })}`);
    expect((globalThis as Record<string, unknown>)[marker]).toBeUndefined();
  });
});

describe('conflicts and candidates', () => {
  it('keeps the structured price, records the disagreement, and fills gaps from selectors', () => {
    const html = `
      <meta property="og:type" content="product"><meta property="og:title" content="Kettle">
      <meta property="product:price:amount" content="12.00"><meta property="product:price:currency" content="USD">
      ${ld({ '@type': 'Product', name: 'Kettle', sku: 'K-1', offers: { '@type': 'Offer', price: '10.00', priceCurrency: 'USD' } })}
      <div class="p"><span class="price">$11.00</span><span class="stock">3 in stock</span><span class="mpn">MPN-9</span></div>`;
    const r = extractProducts({ url: 'https://a.example.com/products/kettle', html }, { selectors: { scope: '.p', price: '.price', stockQuantity: '.stock', mpn: '.mpn' } });
    const p = r.products[0]!;
    expect(r.products).toHaveLength(1);
    expect(p.offers[0]).toMatchObject({ price: { amount: '10.00', currency: 'USD' }, stockQuantity: 3 });
    expect(p.identifiers.mpn).toBe('MPN-9');
    const conflict = p.conflicts.find((c) => c.field === 'offer.price')!;
    expect(conflict.chosen).toBe('10.00 USD');
    expect(conflict.values.map((v) => [v.method, v.value])).toEqual([
      ['json-ld', '10.00 USD'],
      ['open-graph', '12.00 USD'],
      ['selector', '11.00'], // "$" names several currencies
    ]);
  });

  it('does not merge page data into one of several unrelated products', () => {
    const html = `<meta property="og:type" content="product"><meta property="og:title" content="Gift Box">
      ${ld([{ '@type': 'Product', name: 'Lamp', sku: 'L' }, { '@type': 'Product', name: 'Chair', sku: 'C' }])}`;
    const r = page(html);
    expect(r.products.map((p) => p.title)).toEqual(['Lamp', 'Chair', 'Gift Box']);
    expect(r.diagnostics.map((d) => d.code)).toContain('ambiguous_candidate');
  });

  it('does not merge products whose SKUs differ even when one is the only candidate', () => {
    const html = `${ld({ '@type': 'Product', name: 'A', sku: 'A-1' })}${ld({ '@type': 'Product', name: 'A', sku: 'A-2' })}`;
    expect(page(html).products).toHaveLength(2);
  });

  it('keeps offers in different currencies apart', () => {
    const html = ld({ '@type': 'Product', name: 'Mug', offers: [{ '@type': 'Offer', price: '10.00', priceCurrency: 'USD' }, { '@type': 'Offer', price: '9.00', priceCurrency: 'EUR' }] });
    const offers = page(html).products[0]!.offers;
    expect(offers.map((o) => o.price)).toEqual([{ amount: '10.00', currency: 'USD' }, { amount: '9.00', currency: 'EUR' }]);
  });

  it('never infers stock counts or currencies', () => {
    const html = ld({ '@type': 'Product', name: 'Mug', offers: { '@type': 'Offer', price: '$5.00', availability: 'InStock' } });
    const offer = page(html).products[0]!.offers[0]!;
    expect(offer).toMatchObject({ price: { amount: '5.00', currency: null }, availability: 'in_stock', stockQuantity: null });
    const assumed = extractProducts({ url: 'https://a.example.com/p', html }, { currency: 'cad' }).products[0]!.offers[0]!;
    expect(assumed.price).toEqual({ amount: '5.00', currency: 'CAD' });
  });

  it('preserves every digit of an amount', () => {
    const html = '<script type="application/ld+json">{"@type":"Product","name":"Exact","offers":{"@type":"Offer","price":19.999999999999999999,"priceCurrency":"USD"}}</script>';
    expect(page(html).products[0]!.offers[0]!.price!.amount).toBe('19.999999999999999999');
  });
});

describe('helpers', () => {
  it('reads display prices exactly', () => {
    expect(decimalFromPriceText('$1,299.00')).toBe('1299.00');
    expect(decimalFromPriceText('1.299,00 €')).toBe('1299.00');
    expect(decimalFromPriceText('USD 19.99')).toBe('19.99');
    expect(decimalFromPriceText('19,99 €')).toBe('19.99');
    expect(decimalFromPriceText('1 299,50 kr')).toBe('1299.50');
    expect(decimalFromPriceText('$1,299')).toBe('1299');
    // No currency, no separator option: 1299 or 1.299 cannot be told apart.
    expect(decimalFromPriceText('1,299')).toBeNull();
    expect(decimalFromPriceText('1,299', { currency: 'USD' })).toBe('1299');
    expect(decimalFromPriceText('KWD 12.345')).toBe('12.345');
    expect(decimalFromPriceText('1.299', { currency: 'BHD' })).toBe('1.299');
    expect(decimalFromPriceText('1,299', { decimalSeparator: ',' })).toBe('1.299');
    expect(decimalFromPriceText('-4.00')).toBeNull();
    expect(decimalFromPriceText('Free')).toBeNull();
    expect(decimalFromPriceText('1,2,3')).toBeNull();
    expect(decimalFromNumberText('1.25e2')).toBe('125');
    expect(decimalFromNumberText('125e-4')).toBe('0.0125');
    expect(decimalFromNumberText('1e400')).toBeNull();
    expect(decimalFromMinorUnits('1250', 2)).toBe('12.50');
    expect(decimalFromMinorUnits('5', 2)).toBe('0.05');
    expect(decimalFromMinorUnits('1000', 0)).toBe('1000');
  });

  it('parses JSON with exact numbers, limits and null-prototype objects', () => {
    const r = parseJson('{"a": 0.1, "b": [1e2], "__proto__": {"x": 1}}', { maxLength: 100, maxDepth: 5, maxNodes: 50 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = r.value as Record<string, unknown>;
    expect(v['a']).toEqual(new JsonNumber('0.1'));
    expect(Object.getPrototypeOf(v)).toBeNull();
    expect(Object.keys(v)).toContain('__proto__');
    expect(parseJson('[[[[1]]]]', { maxLength: 100, maxDepth: 2, maxNodes: 50 })).toEqual({ ok: false, reason: 'too_deep' });
    expect(parseJson('[1,2,3,4]', { maxLength: 100, maxDepth: 5, maxNodes: 3 })).toEqual({ ok: false, reason: 'too_many_nodes' });
    expect(parseJson('{"a":1}', { maxLength: 3, maxDepth: 5, maxNodes: 50 })).toEqual({ ok: false, reason: 'too_large' });
    expect(parseJson('{"a":1,}', { maxLength: 100, maxDepth: 5, maxNodes: 50 }, false).ok).toBe(false);
    expect(sliceBalanced('var meta = {"a":"}{","b":[1]}; other()', /var meta\s*=\s*/, 1000)).toBe('{"a":"}{","b":[1]}');
  });

  it('resolves URLs safely', () => {
    expect(resolveUrl('/a?utm_source=x&id=1#top', 'https://a.example.com/b')).toEqual({ ok: true, url: 'https://a.example.com/a?id=1' });
    expect(resolveUrl('JavaScript:alert(1)', 'https://a.example.com/')).toEqual({ ok: false, problem: 'unsupported_url_scheme' });
    // Browsers drop tabs and newlines from URLs, so this is a javascript: URL too.
    expect(resolveUrl('java\nscript:alert(1)', 'https://a.example.com/')).toEqual({ ok: false, problem: 'unsupported_url_scheme' });
    expect(resolveUrl('file:///etc/passwd', 'https://a.example.com/')).toEqual({ ok: false, problem: 'unsupported_url_scheme' });
    expect(resolveUrl('http://[::1', null)).toEqual({ ok: false, problem: 'invalid_url' });
  });

  it('matches hosts on label boundaries only', () => {
    expect(hostMatches('cdn.shopify.com', 'shopify.com')).toBe(true);
    expect(hostMatches('shopify.com', 'shopify.com')).toBe(true);
    expect(hostMatches('evilshopify.com', 'shopify.com')).toBe(false);
    expect(hostMatches('shopify.com.attacker.test', 'shopify.com')).toBe(false);
    expect(hostMatches('CDN.Shopify.com.', 'shopify.com')).toBe(true);
    expect(hostMatches('example.com', '')).toBe(false);
  });

  it('detects a platform by host boundary, not substring', () => {
    const html = '<script src="https://cdn.shopify.com.attacker.test/x.js"></script><script src="https://notshopify.test/x.js"></script>';
    expect(page(html).platform).toBeNull();
  });

  it('validates GTIN and ISBN check digits', () => {
    expect(readGtin('0 12345 67890 5')).toEqual({ gtin: '012345678905', valid: true, upc: '012345678905', ean: null, isbn: null });
    expect(readGtin('12345')).toBeNull();
    expect(readIsbn('0-306-40615-2')).toBe('0306406152');
    expect(readIsbn('0306406153')).toBeNull();
  });

  it('reads only stated quantities', () => {
    expect(statedQuantity('12 in stock')).toBe(12);
    expect(statedQuantity('Only 3 left')).toBe(3);
    expect(statedQuantity('1,200 in stock')).toBe(1200);
    expect(statedQuantity('In stock')).toBeNull();
    expect(statedQuantity('2-3 Days')).toBeNull();
  });

  it('classifies URLs without fetching', () => {
    expect(classifyUrl('https://s.example.com/collections/x/products/y', 'shopify')).toBe('product');
    expect(classifyUrl('https://s.example.com/product-category/bags/', 'woocommerce')).toBe('category');
    expect(classifyUrl('https://s.example.com/index.php?route=checkout/cart', 'opencart')).toBe('cart');
    expect(classifyUrl('https://s.example.com/shop/p/planter', 'squarespace')).toBe('product');
    expect(classifyUrl('https://s.example.com/product-page/x', 'wix')).toBe('product');
    expect(classifyUrl('https://s.example.com/products/x.html', 'bigcommerce')).toBe('product');
    expect(classifyUrl('https://s.example.com/cart')).toBe('cart');
    expect(classifyUrl('https://s.example.com/about')).toBe('unknown');
    expect(classifyUrl('not a url')).toBe('unknown');
  });
});
