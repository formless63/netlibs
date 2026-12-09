import { createRateBudget } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { EbayError, encodeSearchFilters, ordersQuery } from '../src/index.ts';
import {
  ACCESS,
  appGranted,
  json,
  leaks,
  NEW_ACCESS,
  order,
  REFRESH,
  setup,
  summary,
  tradingAck,
  userToken,
  watchItem,
  xml,
  type Reply
} from './fixtures.ts';

async function caught(promise: Promise<unknown> | (() => unknown)): Promise<EbayError> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    expect(error).toBeInstanceOf(EbayError);
    expect(leaks(error)).toEqual([]);
    expect(leaks((error as EbayError).toJSON())).toEqual([]);
    return error as EbayError;
  }
  throw new Error('expected a rejection');
}

/** Every request after the application token exchange, in order. */
const browse = (replies: Reply[], extra = {}) => setup([appGranted(), ...replies], extra);

describe('search filters', () => {
  it('encodes the typed filters in a stable order', () => {
    expect(
      encodeSearchFilters({
        priceMin: '10.00',
        priceMax: '50.00',
        priceCurrency: 'USD',
        buyingOptions: ['FIXED_PRICE', 'AUCTION'],
        conditions: ['USED'],
        conditionIds: ['3000'],
        sellers: ['example_seller_one'],
        listedAfter: '2026-05-01T00:00:00.123Z'
      })
    ).toBe(
      'price:[10.00..50.00],priceCurrency:USD,buyingOptions:{FIXED_PRICE|AUCTION},conditions:{USED},conditionIds:{3000},sellers:{example_seller_one},itemStartDate:[2026-05-01T00:00:00Z..]'
    );
    expect(encodeSearchFilters({})).toBeNull();
  });

  it('refuses values that would inject clauses, and inconsistent bounds', async () => {
    expect((await caught(() => encodeSearchFilters({ sellers: ['a|b'] }))).kind).toBe('invalid_input');
    expect((await caught(() => encodeSearchFilters({ sellers: ['x},price:[0..1'] }))).message).not.toContain('price:[0');
    expect((await caught(() => encodeSearchFilters({ priceMin: '10' }))).kind).toBe('invalid_input');
    expect((await caught(() => encodeSearchFilters({ priceMin: '1e3', priceCurrency: 'USD' }))).kind).toBe('invalid_input');
    expect((await caught(() => encodeSearchFilters({ priceMin: '50.00', priceMax: '9.99', priceCurrency: 'USD' }))).kind).toBe('invalid_input');
    expect((await caught(() => encodeSearchFilters({ buyingOptions: ['BARTER' as never] }))).kind).toBe('invalid_input');
  });
});

describe('Browse search', () => {
  it('needs an anchor and checks limits before spending budget', async () => {
    const { client, calls } = setup([]);
    expect((await caught(client.searchListings({ filters: { sellers: ['x'] } }))).kind).toBe('invalid_input');
    expect((await caught(client.searchListings({ query: 'x', limit: 201 }))).kind).toBe('invalid_input');
    expect((await caught(client.searchListings({ query: 'x', pageToken: '10000' }))).kind).toBe('invalid_input');
    expect((await caught(client.searchListings({ query: 'x', pageToken: 'not-ours' }))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });

  it('normalizes listings, keeps asking prices exact and ignores unknown fields', async () => {
    const { client, calls } = browse([
      json({
        href: 'https://api.sandbox.ebay.com/buy/browse/v1/item_summary/search?q=widget',
        total: 3,
        offset: 0,
        limit: 2,
        next: 'https://api.sandbox.ebay.com/buy/browse/v1/item_summary/search?q=widget&limit=2&offset=2',
        itemSummaries: [
          summary(1, { price: { value: '0.10', currency: 'USD', convertedFromValue: '0.09', convertedFromCurrency: 'EUR' } }),
          summary(2, { seller: { userId: 'u-0002', feedbackPercentage: '100.0' }, price: undefined })
        ],
        warnings: [{ errorId: 12002, message: 'Filter ignored' }],
        refinement: { aspectDistributions: [] }
      })
    ]);
    const page = await client.searchListings({ query: 'brass widget', categoryId: '12345', sort: 'newlyListed', limit: 2 });
    const query = Object.fromEntries(calls[1]!.url.searchParams);
    expect(query).toEqual({ q: 'brass widget', category_ids: '12345', sort: 'newlyListed', limit: '2' });
    expect(page.nextPageToken).toBe('2');
    expect(page.total).toBe(3);
    expect(page.warnings).toEqual([{ errorId: 12002, message: 'Filter ignored' }]);
    expect(page.listings[0]).toEqual({
      itemId: 'v1|11000000001|0',
      legacyItemId: '11000000001',
      marketplaceId: 'EBAY_US',
      title: 'Synthetic brass widget 1',
      askingPrice: { value: '0.10', currency: 'USD', convertedFrom: { value: '0.09', currency: 'EUR' } },
      currentBidPrice: null,
      shippingCost: { value: '4.05', currency: 'USD', convertedFrom: null },
      buyingOptions: ['FIXED_PRICE', 'BEST_OFFER'],
      itemUrl: 'https://www.example.com/itm/11000000001',
      seller: { username: 'example_seller_one', userId: null, feedbackScore: 1234, feedbackPercentage: '99.8' },
      condition: 'Used',
      conditionId: '3000',
      categoryId: '12345',
      listedAt: '2026-05-30T08:00:00.000Z',
      endsAt: '2026-06-29T08:00:00.000Z'
    });
    // No price stated: null, never zero.
    expect(page.listings[1]!.askingPrice).toBeNull();
    expect(page.listings[1]!.seller).toEqual({ username: null, userId: 'u-0002', feedbackScore: null, feedbackPercentage: '100.0' });
  });

  it('skips and reports unreadable rows, and fails on an unreadable page', async () => {
    const skippedRows: unknown[] = [];
    const { client } = browse(
      [
        json({ itemSummaries: [summary(1), { title: 'no id' }, summary(3, { price: { value: 19.9, currency: 'USD' } })] }),
        { status: 200, text: '<html>not json</html>' },
        json({ itemSummaries: 'nope' })
      ],
      { onSkipped: (info: unknown) => skippedRows.push(info) }
    );
    const page = await client.searchListings({ query: 'widget' });
    expect(page.listings.map((listing) => listing.legacyItemId)).toEqual(['11000000001']);
    expect(skippedRows).toEqual([
      { operation: 'browse.search', index: 1 },
      { operation: 'browse.search', index: 2 }
    ]);
    expect((await caught(client.searchListings({ query: 'widget' }))).kind).toBe('invalid_response');
    expect((await caught(client.searchListings({ query: 'widget' }))).kind).toBe('invalid_response');
  });

  it('pages with a fixed page size until maxItems', async () => {
    const page = (offset: number, count: number, next: boolean) =>
      json({
        offset,
        limit: 2,
        total: 5,
        itemSummaries: Array.from({ length: count }, (_, index) => summary(offset + index)),
        ...(next ? { next: `https://api.sandbox.ebay.com/buy/browse/v1/item_summary/search?limit=2&offset=${offset + 2}` } : {})
      });
    const { client, calls } = browse([page(0, 2, true), page(2, 2, true), page(4, 1, false)]);
    const all = await client.searchAllListings({ query: 'widget', limit: 2, maxItems: 10 });
    expect(all.listings).toHaveLength(5);
    expect(all.complete).toBe(true);
    expect(all.pages).toBe(3);
    expect(calls.slice(1).map((call) => [call.url.searchParams.get('limit'), call.url.searchParams.get('offset')])).toEqual([
      ['2', null],
      ['2', '2'],
      ['2', '4']
    ]);

    const { client: capped } = browse([page(0, 2, true)]);
    const first = await capped.searchAllListings({ query: 'widget', limit: 2, maxItems: 2 });
    expect(first).toMatchObject({ pages: 1, complete: false });
  });

  it('stops, incomplete, on an empty page that still has a next link or a next link that does not advance', async () => {
    const link = (offset: number) => `https://api.sandbox.ebay.com/buy/browse/v1/item_summary/search?limit=2&offset=${offset}`;
    // eBay claims more but sends nothing: one request, not hundreds.
    const empty = browse([json({ itemSummaries: [], total: 5, offset: 0, limit: 2, next: link(0) })]);
    expect(await empty.client.searchAllListings({ query: 'widget', limit: 2, maxItems: 100 })).toMatchObject({ pages: 1, complete: false });
    expect(empty.calls).toHaveLength(2);

    // A next link pointing back: stop instead of reading the same page forever, and never keep a duplicate.
    const repeat = json({ itemSummaries: [summary(1), summary(2)], total: 50, offset: 0, limit: 2, next: link(0) });
    const looping = browse([repeat, repeat, repeat]);
    const result = await looping.client.searchAllListings({ query: 'widget', limit: 2, maxItems: 100 });
    expect(result).toMatchObject({ pages: 1, complete: false });
    expect(result.listings).toHaveLength(2);
  });

  it('de-duplicates listings that move between pages', async () => {
    const link = (offset: number) => `https://api.sandbox.ebay.com/buy/browse/v1/item_summary/search?limit=2&offset=${offset}`;
    const { client } = browse([
      json({ itemSummaries: [summary(1), summary(2)], total: 3, offset: 0, limit: 2, next: link(2) }),
      json({ itemSummaries: [summary(2), summary(3)], total: 3, offset: 2, limit: 2 })
    ]);
    const result = await client.searchAllListings({ query: 'widget', limit: 2, maxItems: 10 });
    expect(result.listings.map((listing) => listing.legacyItemId)).toEqual(['11000000001', '11000000002', '11000000003']);
    expect(result.complete).toBe(true);
  });

  it('reports a walk stopped by eBay\'s 10 000-item window as incomplete', async () => {
    const replies: Reply[] = [];
    for (let offset = 0; offset < 10_000; offset += 200) {
      const rows = Array.from({ length: 200 }, (_, index) =>
        summary(index, { itemId: `v1|${offset + index}|0`, legacyItemId: String(offset + index + 1) })
      );
      replies.push(json({ itemSummaries: rows, total: 50_000, offset, limit: 200, next: `https://api.sandbox.ebay.com/x?limit=200&offset=${offset + 200}` }));
    }
    const { client } = browse(replies);
    const result = await client.searchAllListings({ query: 'widget', maxItems: 20_000 });
    expect(result.pages).toBe(50);
    expect(result.listings).toHaveLength(10_000);
    expect(result.complete).toBe(false);

    const { client: single } = browse([
      json({ itemSummaries: [summary(1)], total: 50_000, offset: 9_800, limit: 200, next: 'https://api.sandbox.ebay.com/x?limit=200&offset=10000' })
    ]);
    const page = await single.searchListings({ query: 'widget', pageToken: '9800', limit: 200 });
    expect(page).toMatchObject({ nextPageToken: null, windowExhausted: true });
  });

  it('refuses a seller page where eBay dropped the seller filter', async () => {
    const { client, calls } = browse([json({ itemSummaries: [summary(1)], warnings: [{ errorId: 12003, message: 'invalid seller' }] })]);
    const error = await caught(client.sellerListings({ seller: 'example_unknown_seller' }));
    expect(error.code).toBe('unknown_seller');
    const query = Object.fromEntries(calls[1]!.url.searchParams);
    expect(query).toEqual({ category_ids: '0', filter: 'sellers:{example_unknown_seller}', sort: 'newlyListed' });
  });

  it('returns null for an item eBay does not know, and maps rate limits', async () => {
    const { client, calls } = browse([
      json({ errors: [{ errorId: 11001, message: 'The specified item Id was not found.' }] }, 404),
      json({ errors: [{ errorId: 11001, message: 'not found' }] }, 400),
      json({ errors: [{ errorId: 2001, message: 'Too many requests' }] }, 429, { 'retry-after': '30' })
    ]);
    expect(await client.getItem('v1|11000000009|0')).toBeNull();
    expect(await client.getItemByLegacyId('11000000009')).toBeNull();
    expect(calls[2]!.url.pathname).toBe('/buy/browse/v1/item/get_item_by_legacy_id');
    expect(calls[2]!.url.searchParams.get('legacy_item_id')).toBe('11000000009');
    const error = await caught(client.getItem('v1|11000000010|0'));
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterMs).toBe(30_000);
    expect(error.retryable).toBe(true);
    expect((await caught(client.getItem('../../oauth2/token'))).kind).toBe('invalid_input');
  });

  it('reads an item with availability, keeping asking-price and sold quantity apart', async () => {
    const { client, calls } = browse([
      json({
        ...summary(7),
        estimatedAvailabilities: [{ estimatedAvailableQuantity: 4, estimatedSoldQuantity: 11, estimatedAvailabilityStatus: 'IN_STOCK' }],
        watchCount: 9
      })
    ]);
    const item = await client.getItem('v1|11000000007|0');
    expect(calls[1]!.url.pathname).toBe('/buy/browse/v1/item/v1%7C11000000007%7C0');
    expect(item).toMatchObject({
      askingPrice: { value: '19.90', currency: 'USD' },
      availableQuantity: 4,
      soldQuantity: 11,
      availabilityStatus: 'IN_STOCK',
      watchCount: 9
    });
  });
});

describe('limits and transport safety', () => {
  it('refuses locally when the shared rate budget is spent, without a request', async () => {
    const budget = createRateBudget({ capacity: 1, refillPerSecond: 0.001, maxWaitMs: 10 });
    const { client, calls } = setup([appGranted()], { rateBudget: budget });
    const error = await caught(client.searchListings({ query: 'widget' }));
    expect(error.kind).toBe('rate_limited');
    expect(error.detail['source']).toBe('local_rate_budget');
    expect(calls).toHaveLength(1);
  });

  it('times out, honours abort, and refuses oversized answers', async () => {
    const hang: Reply = (_url, init) =>
      new Promise<Response>((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason as Error)));
    const { client } = browse([hang], { timeoutMs: 30 });
    expect((await caught(client.searchListings({ query: 'widget' }))).kind).toBe('timeout');

    const { client: second } = browse([hang]);
    const controller = new AbortController();
    const pending = second.searchListings({ query: 'widget' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    expect((await caught(pending)).kind).toBe('aborted');

    const { client: third } = browse([json({ itemSummaries: [summary(1, { title: 'x'.repeat(5000) })] })], { maxResponseBytes: 1024 });
    expect((await caught(third.searchListings({ query: 'widget' }))).kind).toBe('invalid_response');
  });

  it('never puts a credential in a URL or a result', async () => {
    const { client, calls } = browse([json({ itemSummaries: [summary(1)] })]);
    const page = await client.searchListings({ query: 'widget' });
    expect(leaks(page)).toEqual([]);
    for (const call of calls) expect(leaks(call.url.toString())).toEqual([]);
  });
});

describe('Sell Fulfillment orders', () => {
  it('builds the filter grammar eBay documents', async () => {
    expect(
      ordersQuery({ modifiedSince: '2026-05-01T00:00:00Z', fulfillment: 'NOT_STARTED|IN_PROGRESS', limit: 200, offset: 400, taxBreakdown: true })
    ).toEqual({
      filter: 'lastmodifieddate:[2026-05-01T00:00:00.000Z..],orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}',
      limit: '200',
      offset: '400',
      fieldGroups: 'TAX_BREAKDOWN'
    });
    expect((await caught(() => ordersQuery({ fulfillment: 'FULFILLED' as never }))).kind).toBe('invalid_input');
    expect((await caught(() => ordersQuery({ limit: 201 }))).kind).toBe('invalid_input');
    expect((await caught(() => ordersQuery({ createdSince: 'yesterday' }))).kind).toBe('invalid_input');
  });

  it('normalizes an order with exact amounts and no personal data beyond the handle', async () => {
    const { client, calls } = setup([json({ orders: [order()], total: 1, offset: 0, limit: 50 })]);
    const page = await client.forUser({ token: userToken() }).getOrders();
    expect(calls[0]!.init.headers['authorization']).toBe(`Bearer ${ACCESS}`);
    const result = page.orders[0]!;
    expect(result).toMatchObject({
      orderId: '11-00001-00001',
      salesRecordReference: '1001',
      buyerUsername: 'example_buyer_one',
      marketplaceId: 'EBAY_US',
      paymentStatus: 'PARTIALLY_REFUNDED',
      fulfillmentStatus: 'FULFILLED',
      cancelState: 'NONE_REQUESTED',
      paidAt: '2026-05-20T10:01:00.000Z',
      shipTo: { countryCode: 'US', stateOrProvince: 'NY' }
    });
    expect(result.amounts.total).toEqual({ value: '54.00', currency: 'USD', convertedFrom: null });
    expect(result.amounts.priceDiscount?.value).toBe('-5.00');
    expect(result.amounts.marketplaceFee?.value).toBe('7.13');
    // 10.10 + 0.20, exactly; the pending refund is not counted.
    expect(result.amounts.refunded).toEqual({ value: '10.30', currency: 'USD' });
    const line = result.lines[0]!;
    // 50.00 / 3 does not terminate: no unit price rather than a rounded one.
    expect(line.unitPrice).toBeNull();
    expect(line.tax).toEqual({ value: '4.00', currency: 'USD' });
    expect(line.collectAndRemitTax).toEqual({ value: '4.00', currency: 'USD' });
    const text = JSON.stringify(page);
    for (const personal of ['Example Person', 'buyer@example.com', '555 0142', '1 Example Way', 'EXAMPLE-TAX-ID', 'gift@example.com']) {
      expect(text).not.toContain(personal);
    }
  });

  it('keeps unknown statuses visible and never adds currencies together', async () => {
    const { client } = setup([
      json({
        orders: [
          order({
            orderPaymentStatus: 'SOMETHING_NEW',
            paymentSummary: {
              refunds: [
                { refundId: 'r1', refundStatus: 'REFUNDED', amount: { value: '1.00', currency: 'USD' } },
                { refundId: 'r2', refundStatus: 'REFUNDED', amount: { value: '1.00', currency: 'CAD' } }
              ]
            },
            lineItems: [{ ...(order()['lineItems'] as Record<string, unknown>[])[0], quantity: 2 }]
          })
        ]
      })
    ]);
    const [result] = (await client.forUser({ token: userToken() }).getOrders()).orders;
    expect(result!.paymentStatus).toBe('unrecognized');
    expect(result!.providerStatus.payment).toBe('SOMETHING_NEW');
    expect(result!.amounts.refunded).toBeNull();
    expect(result!.lines[0]!.unitPrice).toEqual({ value: '25.00', currency: 'USD' });
  });

  it('reports refunds as unknown, not zero, when a refund status is missing or unrecognized', async () => {
    const refund = (refundStatus?: string) => ({
      refundId: '5000000009',
      ...(refundStatus === undefined ? {} : { refundStatus }),
      amount: { value: '2.00', currency: 'USD' }
    });
    const { client } = setup([
      json({
        orders: [
          order({ orderId: '11-00001-00011', paymentSummary: { refunds: [refund()] } }),
          order({ orderId: '11-00001-00012', paymentSummary: { refunds: [refund('SOMETHING_NEW')] } }),
          order({ orderId: '11-00001-00013', paymentSummary: { refunds: [refund('PENDING')] } }),
          order({ orderId: '11-00001-00014', paymentSummary: { refunds: [] } })
        ]
      })
    ]);
    const { orders } = await client.forUser({ token: userToken() }).getOrders();
    expect(orders.map((entry) => entry.amounts.refunded)).toEqual([
      null,
      null,
      { value: '0.00', currency: 'USD' },
      { value: '0.00', currency: 'USD' }
    ]);
  });

  it('derives the subtotal from line costs when eBay omits it, and reads an empty tax list as zero', async () => {
    const base = order();
    const line = (base['lineItems'] as Record<string, unknown>[])[0]!;
    const { client } = setup([
      json({
        orders: [
          order({
            pricingSummary: { total: { value: '61.25', currency: 'USD' } },
            lineItems: [
              { ...line, taxes: [], ebayCollectAndRemitTaxes: [] },
              { ...line, lineItemId: '10000000002', lineItemCost: { value: '7.25', currency: 'USD' } }
            ]
          }),
          order({ orderId: '11-00001-00021' })
        ]
      })
    ]);
    const [derived, reported] = (await client.forUser({ token: userToken() }).getOrders()).orders;
    expect(derived!.amounts.priceSubtotal).toEqual({ value: '57.25', currency: 'USD', convertedFrom: null });
    expect(derived!.amounts.priceSubtotalSource).toBe('lines');
    expect(derived!.lines[0]!.tax).toEqual({ value: '0.00', currency: 'USD' });
    expect(derived!.lines[0]!.collectAndRemitTax).toEqual({ value: '0.00', currency: 'USD' });
    expect(reported!.amounts.priceSubtotalSource).toBe('ebay');
  });

  it('fails the page on a malformed order instead of skipping it', async () => {
    const { client } = setup([
      json({ orders: [order(), order({ orderId: '11-00001-00002', pricingSummary: { total: { value: 54.0, currency: 'USD' } } })] })
    ]);
    const error = await caught(client.forUser({ token: userToken() }).getOrders());
    expect(error.kind).toBe('invalid_response');
  });

  it('reads every page, de-duplicates and returns an inclusive watermark', async () => {
    const page = (orders: unknown[], offset: number, total: number, next: boolean) =>
      json({ orders, offset, limit: 2, total, ...(next ? { next: 'https://api.sandbox.ebay.com/sell/fulfillment/v1/order?offset=x' } : {}) });
    const { client, calls } = setup([
      page([order(), order({ orderId: '11-00001-00002', lastModifiedDate: '2026-05-25T00:00:00.000Z' })], 0, 3, true),
      page([order({ orderId: '11-00001-00002', lastModifiedDate: '2026-05-25T00:00:00.000Z' })], 2, 3, false)
    ]);
    const result = await client.forUser({ token: userToken() }).listOrders({ modifiedSince: '2026-05-01T00:00:00Z', limit: 2 });
    expect(result.orders.map((entry) => entry.orderId)).toEqual(['11-00001-00001', '11-00001-00002']);
    expect(result).toMatchObject({ pages: 2, complete: true, watermark: '2026-05-25T00:00:00.000Z' });
    expect(calls[1]!.url.searchParams.get('offset')).toBe('2');
  });

  it('gives no watermark for a partial walk, and pages one at a time through iterateOrders', async () => {
    const page = (orders: unknown[], offset: number) =>
      json({ orders, offset, limit: 1, total: 3, next: 'https://api.sandbox.ebay.com/sell/fulfillment/v1/order?offset=x' });
    const later = order({ orderId: '11-00001-00002', lastModifiedDate: '2026-05-30T00:00:00.000Z' });
    const partial = setup([page([later], 0)]);
    const result = await partial.client.forUser({ token: userToken() }).listOrders({ limit: 1, maxPages: 1 });
    // The one order read is the latest, but older ones on later pages were not read: no resume point.
    expect(result).toMatchObject({ pages: 1, complete: false, watermark: null });

    const walk = setup([page([order()], 0), page([later], 1), json({ orders: [], offset: 2, limit: 1, total: 3 })]);
    const offsets: number[] = [];
    for await (const each of walk.client.forUser({ token: userToken() }).iterateOrders({ limit: 1 })) offsets.push(each.offset);
    expect(offsets).toEqual([0, 1, 2]);
    expect(walk.calls.map((call) => call.url.searchParams.get('offset'))).toEqual(['0', '1', '2']);
  });

  it('reads shipments and returns null for an unknown order', async () => {
    const { client, calls } = setup([
      json({
        fulfillments: [
          {
            fulfillmentId: '9400000000000000000001',
            shippingCarrierCode: 'USPS',
            shipmentTrackingNumber: '9400000000000000000001',
            shippedDate: '2026-05-21T00:00:00.000Z',
            lineItems: [{ lineItemId: '20000000001', quantity: 3 }]
          }
        ]
      }),
      json({ errors: [{ errorId: 32100, message: 'Invalid order ID' }] }, 404)
    ]);
    const user = client.forUser({ token: userToken() });
    expect(await user.getShippingFulfillments('11-00001-00001')).toEqual([
      {
        fulfillmentId: '9400000000000000000001',
        carrierCode: 'USPS',
        trackingNumber: '9400000000000000000001',
        shippedAt: '2026-05-21T00:00:00.000Z',
        lines: [{ lineItemId: '20000000001', quantity: 3 }]
      }
    ]);
    expect(calls[0]!.url.pathname).toBe('/sell/fulfillment/v1/order/11-00001-00001/shipping_fulfillment');
    expect(await user.getOrder('11-00001-00099')).toBeNull();
  });

  it('reports a missing scope as forbidden', async () => {
    const { client } = setup([json({ errors: [{ errorId: 1100, message: 'Access denied: Insufficient permissions' }] }, 403)]);
    expect((await caught(client.forUser({ token: userToken() }).getOrders())).kind).toBe('forbidden');
  });
});

describe('Trading reads (watch list and won items)', () => {
  it('sends the documented headers and an XML body with no credentials in it', async () => {
    const skippedRows: unknown[] = [];
    const { client, calls } = setup([
      xml(
        tradingAck(
          'GetMyeBayBuying',
          `<WatchList><ItemArray>${watchItem('110000000101')}${watchItem('110000000102', '7.05')}<Item><Title>no id</Title></Item></ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>3</TotalNumberOfEntries></PaginationResult></WatchList>`
        )
      )
    ], { onSkipped: (info) => skippedRows.push(info) });
    const page = await client.forUser({ token: userToken() }).getWatchlistPage({ entriesPerPage: 50 });
    const call = calls[0]!;
    expect(call.url.toString()).toBe('https://api.sandbox.ebay.com/ws/api.dll');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toMatchObject({
      'x-ebay-api-call-name': 'GetMyeBayBuying',
      'x-ebay-api-siteid': '0',
      'x-ebay-api-compatibility-level': '1489',
      'x-ebay-api-iaf-token': ACCESS,
      'content-type': 'text/xml; charset=utf-8'
    });
    expect(call.init.body).toContain('<GetMyeBayBuyingRequest xmlns="urn:ebay:apis:eBLBaseComponents">');
    expect(call.init.body).toContain('<WatchList><Include>true</Include><Pagination><EntriesPerPage>50</EntriesPerPage><PageNumber>1</PageNumber></Pagination></WatchList>');
    expect(leaks(call.init.body)).toEqual([]);
    expect(page.items[0]).toEqual({
      legacyItemId: '110000000101',
      title: 'Synthetic lamp 110000000101 & shade',
      itemUrl: 'https://www.example.com/itm/110000000101',
      endsAt: '2026-06-10T00:00:00.000Z',
      sellerUserId: 'example_seller_two',
      currentPrice: { value: '12.50', currency: 'USD', convertedFrom: null },
      listingType: 'FixedPriceItem'
    });
    expect(page.items).toHaveLength(2);
    expect(page).toMatchObject({ totalPages: 1, totalEntries: 3, hasMore: false });
    expect(skippedRows).toEqual([{ operation: 'trading.watchlist', index: 2 }]);
  });

  it('walks watch-list pages and de-duplicates repeated items', async () => {
    const pageOf = (ids: string[], total: number) =>
      xml(
        tradingAck(
          'GetMyeBayBuying',
          `<WatchList><ItemArray>${ids.map((id) => watchItem(id)).join('')}</ItemArray><PaginationResult><TotalNumberOfPages>${total}</TotalNumberOfPages><TotalNumberOfEntries>3</TotalNumberOfEntries></PaginationResult></WatchList>`
        )
      );
    const { client } = setup([pageOf(['110000000201', '110000000202'], 2), pageOf(['110000000202', '110000000203'], 2)]);
    const result = await client.forUser({ token: userToken() }).getWatchlist({ entriesPerPage: 2 });
    expect(result.items.map((item) => item.legacyItemId)).toEqual(['110000000201', '110000000202', '110000000203']);
    expect(result).toMatchObject({ pages: 2, complete: true });
  });

  it('refreshes once when Trading reports an expired token, then repeats the read', async () => {
    const expired = xml(
      tradingAck(
        'GetMyeBayBuying',
        `<Errors><ShortMessage>IAF token supplied is expired ${ACCESS}</ShortMessage><ErrorCode>21917053</ErrorCode><SeverityCode>Error</SeverityCode></Errors>`,
        'Failure'
      )
    );
    const { client, calls } = setup([expired, json({ access_token: NEW_ACCESS, expires_in: 7200 }), xml(tradingAck('GetMyeBayBuying', '<WatchList/>'))]);
    const page = await client.forUser({ token: userToken() }).getWatchlistPage();
    expect(page.items).toEqual([]);
    expect(calls[2]!.init.headers['x-ebay-api-iaf-token']).toBe(NEW_ACCESS);
  });

  it('maps Trading failures and refuses unparseable XML', async () => {
    const failure = (code: string) =>
      xml(
        tradingAck(
          'GetMyeBayBuying',
          `<Errors><ShortMessage>Refused for ${REFRESH}</ShortMessage><ErrorCode>${code}</ErrorCode><SeverityCode>Error</SeverityCode></Errors>`,
          'Failure'
        )
      );
    const { client } = setup([
      failure('518'),
      failure('37'),
      xml('<!DOCTYPE x [<!ENTITY a "b">]><GetMyeBayBuyingResponse/>'),
      xml(tradingAck('GetUser', ''))
    ]);
    const user = client.forUser({ token: userToken() });
    const limited = await caught(user.getWatchlistPage());
    expect(limited.kind).toBe('rate_limited');
    expect(limited.providerCode).toBe('518');
    expect(limited.message).toContain('[redacted]');
    expect((await caught(user.getWatchlistPage())).kind).toBe('invalid_request');
    expect((await caught(user.getWatchlistPage())).kind).toBe('invalid_response');
    expect((await caught(user.getWatchlistPage())).kind).toBe('invalid_response');
  });

  it('refuses Trading on a marketplace without a site id, without a request', async () => {
    const { client, calls } = setup([], { marketplaceId: 'EBAY_MOTORS_XX' });
    const error = await caught(client.forUser({ token: userToken() }).getWatchlistPage());
    expect(error.code).toBe('marketplace_unsupported');
    expect(calls).toHaveLength(0);
  });

  it('groups won items into purchases, combined checkouts and single lines alike', async () => {
    const transaction = (id: string, price: string, extra = '') =>
      `<Transaction><TransactionID>${id}</TransactionID><OrderLineItemID>110000000301-${id}</OrderLineItemID><QuantityPurchased>1</QuantityPurchased><CreatedDate>2026-05-0${id.slice(-1)}T00:00:00.000Z</CreatedDate><TransactionPrice currencyID="USD">${price}</TransactionPrice><TotalTransactionPrice currencyID="USD">${price}</TotalTransactionPrice><Item><ItemID>11000000030${id.slice(-1)}</ItemID><Title>Synthetic clock ${id}</Title><Seller><UserID>example_seller_three</UserID></Seller></Item>${extra}</Transaction>`;
    const won = tradingAck(
      'GetMyeBayBuying',
      `<WonList><OrderTransactionArray>
        <OrderTransaction><Order><OrderID>99-00001-00001</OrderID><CreatedTime>2026-05-01T00:00:00.000Z</CreatedTime><Total currencyID="USD">30.30</Total><TransactionArray>${transaction('9001', '10.10')}${transaction('9002', '20.20')}</TransactionArray></Order></OrderTransaction>
        <OrderTransaction>${transaction('9003', '0.10', '<ShippingServiceSelected><ShippingServiceCost currencyID="USD">0.20</ShippingServiceCost></ShippingServiceSelected>')}</OrderTransaction>
      </OrderTransactionArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>3</TotalNumberOfEntries></PaginationResult></WonList>`
    );
    const { client, calls } = setup([xml(won)]);
    const result = await client.forUser({ token: userToken() }).getPurchases({ durationInDays: 30 });
    expect(calls[0]!.init.body).toContain('<WonList><Include>true</Include><DurationInDays>30</DurationInDays>');
    expect(result.complete).toBe(true);
    expect(result.purchases).toHaveLength(2);
    expect(result.purchases[0]).toMatchObject({
      key: '99-00001-00001',
      orderId: '99-00001-00001',
      sellerUserId: 'example_seller_three',
      createdAt: '2026-05-01T00:00:00.000Z',
      orderTotal: { value: '30.30', currency: 'USD' },
      linesTotal: { value: '30.30', currency: 'USD' }
    });
    expect(result.purchases[1]).toMatchObject({
      key: 'line:110000000301-9003',
      orderId: null,
      orderTotal: null,
      linesTotal: { value: '0.10', currency: 'USD' },
      shippingCost: { value: '0.20', currency: 'USD' }
    });
    expect(result.purchases[1]!.lines[0]!.shippingCost).toEqual({ value: '0.20', currency: 'USD', convertedFrom: null });
    // A multi-line checkout with no order-level shipping figure: per-line costs are not added up.
    expect(result.purchases[0]!.shippingCost).toBeNull();
  });

  it('keeps distinct auction wins that share TransactionID 0', async () => {
    // eBay gives every auction win TransactionID 0: only OrderLineItemID (or ItemID) tells them apart.
    const win = (itemId: string, lineId: string | null, price: string, tax = '') =>
      `<OrderTransaction><Transaction><TransactionID>0</TransactionID>${lineId ? `<OrderLineItemID>${lineId}</OrderLineItemID>` : ''}<QuantityPurchased>1</QuantityPurchased><TransactionPrice currencyID="USD">${price}</TransactionPrice><TotalTransactionPrice currencyID="USD">${price}</TotalTransactionPrice>${tax}<Item><ItemID>${itemId}</ItemID></Item></Transaction></OrderTransaction>`;
    const salesTax = (value: string) => `<ShippingDetails><SalesTax><SalesTaxAmount currencyID="USD">${value}</SalesTaxAmount></SalesTax></ShippingDetails>`;
    const won = tradingAck(
      'GetMyeBayBuying',
      `<WonList><OrderTransactionArray>${win('110000000401', '110000000401-0', '5.00', salesTax('0.40'))}${win('110000000402', '110000000402-0', '6.00')}${win('110000000403', null, '7.00')}${win('110000000404', null, '8.00')}${win('110000000401', '110000000401-0', '5.00', salesTax('0.40'))}</OrderTransactionArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages></PaginationResult></WonList>`
    );
    const { client } = setup([xml(won)]);
    const { purchases } = await client.forUser({ token: userToken() }).getPurchases();
    // Four distinct wins; the fifth entry repeats the first and is kept once.
    expect(purchases.map((purchase) => purchase.key)).toEqual([
      'line:110000000401-0',
      'line:110000000402-0',
      'line:110000000403-0',
      'line:110000000404-0'
    ]);
    expect(purchases.map((purchase) => purchase.lines[0]!.transactionId)).toEqual(['0', '0', '0', '0']);
    expect(purchases[0]!.salesTax).toEqual({ value: '0.40', currency: 'USD' });
    expect(purchases[1]!.salesTax).toBeNull();
  });

  it('refuses a won line it could not tell apart from another', async () => {
    const won = tradingAck(
      'GetMyeBayBuying',
      '<WonList><OrderTransactionArray><OrderTransaction><Transaction><TransactionID>0</TransactionID><QuantityPurchased>1</QuantityPurchased></Transaction></OrderTransaction></OrderTransactionArray></WonList>'
    );
    const { client } = setup([xml(won)]);
    expect((await caught(client.forUser({ token: userToken() }).getPurchases())).kind).toBe('invalid_response');
  });

  it('fails loudly on a malformed purchase', async () => {
    const won = tradingAck(
      'GetMyeBayBuying',
      '<WonList><OrderTransactionArray><OrderTransaction><Transaction><TransactionID>9004</TransactionID><TransactionPrice currencyID="USD">ten</TransactionPrice></Transaction></OrderTransaction></OrderTransactionArray></WonList>'
    );
    const { client } = setup([xml(won)]);
    expect((await caught(client.forUser({ token: userToken() }).getPurchases())).kind).toBe('invalid_response');
  });
});

describe('keepRaw', () => {
  it('adds eBay answers as received only when asked, never with credentials', async () => {
    const searchBody = { itemSummaries: [summary(1)], total: 1, offset: 0, limit: 50, extraField: 'kept' };
    const ordersBody = { orders: [order()], total: 1, offset: 0, limit: 50 };
    const watchXml = tradingAck(
      'GetMyeBayBuying',
      `<WatchList><ItemArray>${watchItem('110000000201')}</ItemArray><PaginationResult><TotalNumberOfPages>1</TotalNumberOfPages><TotalNumberOfEntries>1</TotalNumberOfEntries></PaginationResult></WatchList>`
    );

    const off = setup([appGranted(), json(searchBody), json(ordersBody), xml(watchXml)]);
    const offPage = await off.client.searchListings({ query: 'widget' });
    const offOrders = await off.client.forUser({ token: userToken() }).getOrders();
    const offWatch = await off.client.forUser({ token: userToken() }).getWatchlistPage();
    expect('raw' in offPage).toBe(false);
    expect('raw' in offPage.listings[0]!).toBe(false);
    expect('raw' in offOrders).toBe(false);
    expect('raw' in offOrders.orders[0]!).toBe(false);
    expect('raw' in offWatch).toBe(false);

    const on = setup([appGranted(), json(searchBody), json(ordersBody), xml(watchXml), xml(watchXml)], { keepRaw: true });
    const page = await on.client.searchListings({ query: 'widget' });
    expect(page.raw).toEqual(searchBody);
    expect(page.listings[0]!.raw).toEqual(searchBody.itemSummaries[0]);
    const user = on.client.forUser({ token: userToken() });
    const orders = await user.getOrders();
    expect(orders.raw).toEqual(ordersBody);
    // The normalized order leaves buyer personal data out; the raw one is eBay's object, personal data included.
    expect(orders.orders[0]!.raw).toEqual(ordersBody.orders[0]);
    const watch = await user.getWatchlistPage();
    expect(watch.raw).toBe(watchXml);
    const all = await user.getWatchlist();
    expect(all.rawPages).toEqual([watchXml]);
    expect(leaks([page, orders, watch, all])).toEqual([]);
  });
});
