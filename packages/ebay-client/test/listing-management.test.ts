import { describe, expect, it } from 'bun:test';
import {
  EBAY_SCOPE_BASE,
  EBAY_SCOPE_SELL_LISTING,
  EBAY_SCOPE_SELL_LISTING_READ,
  EBAY_SCOPE_SELL_ACCOUNT_READONLY,
  EBAY_SCOPE_SELL_INVENTORY,
  type EbayListingCreateInput
} from '../src/index.ts';
import { setup, json, userToken, appGranted, ACCESS, leaks } from './fixtures.ts';

const scopes = [EBAY_SCOPE_BASE, EBAY_SCOPE_SELL_LISTING, EBAY_SCOPE_SELL_ACCOUNT_READONLY, EBAY_SCOPE_SELL_INVENTORY];
const draft: EbayListingCreateInput = {
  sku: 'fixture-widget',
  idempotencyKey: '0123456789abcdef0123456789abcdef',
  title: 'Widget',
  description: 'Synthetic widget',
  categoryId: '100',
  conditionId: '3000',
  aspects: [{ name: 'Brand', values: ['Example'] }],
  imageUrls: ['https://i.example.test/image.jpg'],
  quantity: 1,
  price: '19.99',
  location: { country: 'US', postalCode: '10001' },
  policyIds: { payment: '1', return: '2', fulfillment: '3' }
};
const observed = {
  listingId: '123',
  marketplace: 'EBAY_US',
  items: [
    {
      sku: draft.sku,
      itemTerms: {
        availability: { quantityAvailable: 1 },
        pricingTerms: { fixedPrice: { original: { value: '19.99', currency: 'USD' } } }
      }
    }
  ],
  sellerProduct: null,
  listingTerms: null
};
const response = (method: string, body: unknown) => json({ data: { [method]: body } });
const validated = {
  __typename: 'CreateListingValidationSuccess',
  warnings: [{ warningCode: 'FIXTURE_WARNING' }],
  listingFees: [{ listingFeeType: 'INSERTION', feeAmount: { value: '0.35', currency: 'USD' } }]
};
const executed = { __typename: 'CreateListingSuccess', listing: { listingId: '123' }, warnings: [], listingFees: [] };
describe('seller listing operations', () => {
  it('separates explicit validation and execution with a fixed key, retains fees and forwards exact decimal text', async () => {
    const { client, calls } = setup([response('createListing', validated), response('createListing', executed)]);
    const api = client.forUser({ token: userToken({ scopes }) }).listings;
    expect(await api.validateCreate(draft)).toMatchObject({
      outcome: 'validated',
      listingId: null,
      warningCodes: ['FIXTURE_WARNING'],
      fees: [{ type: 'INSERTION', amount: '0.35', currency: 'USD' }]
    });
    expect(await api.create(draft)).toMatchObject({ outcome: 'executed', listingId: '123' });
    const bodies = calls.map((c) => JSON.parse(c.init.body!));
    expect(bodies.map((b) => b.variables.input.options.operationMode)).toEqual(['VALIDATE', 'EXECUTE']);
    expect(bodies[1].variables.input).toMatchObject({
      sku: draft.sku,
      inventoryTrackingBySku: true,
      idempotencyKey: draft.idempotencyKey,
      listingItems: { items: [{ itemTerms: { pricingTerms: { fixedPrice: '19.99' } } }] }
    });
    expect(calls.map((c) => c.url.href)).toEqual(Array(2).fill('https://graphqlapi.sandbox.ebay.com/graphql'));
    expect(calls[0]?.init.headers.authorization).toBe('Bearer ' + ACCESS);
  });
  it('never replays a mutation after 401 or a dropped response, and refuses top-level errors, partial success and wrong result modes', async () => {
    for (const reply of [
      json({}, 401),
      () => {
        throw new Error('synthetic disconnect');
      },
      json({ data: { createListing: executed }, errors: [{ message: ACCESS }] }),
      response('createListing', validated)
    ]) {
      const { client, calls } = setup([reply]);
      const api = client.forUser({ token: userToken({ scopes }) }).listings;
      let error: unknown;
      try {
        await api.create(draft);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(Error);
      expect(leaks(error)).toEqual([]);
      expect(calls.length).toBe(1);
    }
  });
  it('returns business violations and sends selective title/description changes and explicit ending reason', async () => {
    const { client, calls } = setup([
      response('createListing', {
        __typename: 'CreateListingValidationError',
        errorCode: 'LSTNG_CREATE_VALIDATION_ERROR',
        warnings: [],
        violations: [{ violationCode: 'LSTNG_SKU_IN_USE', inputPath: ['sku'] }]
      }),
      response('updateListing', { __typename: 'UpdateListingValidationSuccess' }),
      response('updateListing', { __typename: 'UpdateListingSuccess', listing: { listingId: '123' } }),
      response('endListing', { __typename: 'EndListingSuccess', listing: { listingId: '123' } })
    ]);
    const api = client.forUser({ token: userToken({ scopes }) }).listings;
    expect((await api.create(draft)).violations).toEqual([{ code: 'LSTNG_SKU_IN_USE', path: ['sku'] }]);
    await api.validateRevision({ listingId: '123', title: 'Changed' });
    await api.revise({ listingId: '123', title: 'Changed' });
    await api.end({ listingId: '123', reason: 'NOT_AVAILABLE' });
    expect(JSON.parse(calls[2]!.init.body!).variables.input).toEqual({
      listingIdentifier: { listingId: '123' },
      marketplace: 'EBAY_US',
      product: { title: 'Changed' },
      options: { operationMode: 'EXECUTE' }
    });
    expect(JSON.parse(calls[3]!.init.body!).variables.input).toEqual({
      listingIdentifier: { listingId: '123' },
      endListingReason: 'NOT_AVAILABLE'
    });
  });
  it('updates absolute price and quantity for a specific SKU without re-sending product fields', async () => {
    const { client, calls } = setup([
      response('updateListing', { __typename: 'UpdateListingSuccess', listing: { listingId: '123' } })
    ]);
    await client
      .forUser({ token: userToken({ scopes }) })
      .listings.revise({ listingId: '123', item: { sku: draft.sku, price: '14.50', quantity: 0 } });
    const payload = JSON.parse(calls[0]!.init.body!).variables.input;
    expect(payload.product).toBeUndefined();
    expect(payload.listingItems.items).toEqual([
      { sku: draft.sku, itemTerms: { pricingTerms: { fixedPrice: '14.50' }, availability: { quantityAvailable: 0 } } }
    ]);
  });
  it('requires seller consent for writes; reads authenticate by ID, and bound search checks SKU, marketplace and cursor', async () => {
    const { client, calls } = setup([
      response('sellerListings', {
        __typename: 'ListingsSuccess',
        listings: [{ __typename: 'ListingSuccess', listingId: '123', listing: observed }]
      }),
      response('sellerListingSearch', {
        page: {
          __typename: 'SellerListings',
          listings: [{ listingId: '123', listing: observed }],
          pagination: { nextCursor: 'second', totalElements: 2 }
        }
      }),
      response('sellerListingSearch', {
        page: {
          __typename: 'SellerListings',
          listings: [{ listingId: '123', listing: { ...observed, marketplace: 'EBAY_DE' } }],
          pagination: { nextCursor: null, totalElements: 1 }
        }
      })
    ]);
    const api = client.forUser({ token: userToken({ scopes: [EBAY_SCOPE_SELL_LISTING_READ] }) }).listings;
    await expect(api.create(draft)).rejects.toThrow('consent');
    expect((await api.get('123')).items[0]?.price).toEqual({ value: '19.99', currency: 'USD' });
    expect((await api.searchSku(draft.sku, 'scheduled')).nextPage).toEqual({ cursor: 'second', index: 1 });
    await expect(api.searchSku(draft.sku, 'ended', { cursor: 'second', index: 1 })).rejects.toThrow('inconsistent');
    expect(JSON.parse(calls[2]!.init.body!).variables.input).toEqual({
      filters: { skus: [draft.sku], marketplaces: ['EBAY_US'] },
      pagination: { pageCursor: 'second', pageIndex: 1 }
    });
  });
});
describe('listing resources', () => {
  it('binds taxonomy and policy reads to the client marketplace and verified scopes', async () => {
    const { client, calls } = setup([
      appGranted(),
      json({ categoryTreeId: '0', categoryTreeVersion: '42' }),
      json({
        aspects: [
          {
            localizedAspectName: 'Brand',
            aspectConstraint: { aspectRequired: true, aspectMode: 'FREE_TEXT', itemToAspectCardinality: 'SINGLE' }
          }
        ]
      }),
      json({
        itemConditionPolicies: [{ categoryId: '100', categoryTreeId: '0', itemConditions: [{ conditionId: '3000' }] }]
      }),
      json({
        paymentPolicies: [
          {
            name: 'Standard',
            marketplaceId: 'EBAY_US',
            paymentPolicyId: '1',
            categoryTypes: [{ name: 'ALL_EXCLUDING_MOTORS_VEHICLES' }]
          }
        ],
        total: 1
      }),
      json({ paymentPolicies: [], total: 4, next: 'https://other.example.test/' })
    ]);
    expect(await client.listingMetadata.defaultTree()).toEqual({ id: '0', version: '42' });
    expect((await client.listingMetadata.aspects('0', '100'))[0]).toMatchObject({
      name: 'Brand',
      required: true,
      allowsMultiple: false
    });
    expect((await client.listingMetadata.conditions('100'))?.conditions[0]?.id).toBe('3000');
    const seller = client.forUser({ token: userToken({ scopes }) });
    expect((await seller.businessPolicies('payment'))[0]?.id).toBe('1');
    await expect(seller.businessPolicies('payment')).rejects.toThrow('incomplete');
    expect(calls[3]!.url.searchParams.get('filter')).toBe('categoryIds:{100}');
  });
  it('identifies leaf categories and rejects suggestions for an unrelated tree', async () => {
    const { client } = setup([
      appGranted(),
      json({
        categoryTreeId: '0',
        categoryTreeVersion: '42',
        categorySubtreeNode: { category: { categoryId: '123', categoryName: 'Widgets' }, leafCategoryTreeNode: true }
      }),
      json({ categoryTreeId: '5', categoryTreeVersion: '1', categorySuggestions: [] })
    ]);
    expect(await client.listingMetadata.category('0', '123')).toMatchObject({ id: '123', leaf: true, name: 'Widgets' });
    await expect(client.listingMetadata.suggestions('0', 'widget')).rejects.toThrow('identity');
  });
  it('uploads private bytes with an isolated multipart request, validates the returned Location and reads EPS metadata', async () => {
    const location = 'https://apim.sandbox.ebay.com/commerce/media/v1_beta/image/fixture1';
    const metadata = { imageUrl: 'https://i.example.test/photo.jpg', expirationDate: '2027-01-01T00:00:00Z' };
    const bodies: number[][] = [];
    const { client } = setup([json(metadata)], {
      imageFetch: async (url, init) => {
        expect(url).toBe('https://apim.sandbox.ebay.com/commerce/media/v1_beta/image/create_image_from_file');
        expect(init.headers['content-type']).toBeUndefined();
        const file = init.body.get('image') as File;
        bodies.push([...new Uint8Array(await file.arrayBuffer())]);
        return Response.json(metadata, { status: 201, headers: { Location: location } });
      }
    });
    const seller = client.forUser({ token: userToken({ scopes }) });
    const uploaded = await Promise.all(
      [
        [0, 255, 1],
        [1, 254, 0]
      ].map((b) => seller.uploadImage({ bytes: new Uint8Array(b), type: 'image/jpeg' }))
    );
    expect(bodies).toEqual([
      [0, 255, 1],
      [1, 254, 0]
    ]);
    expect(uploaded[0]).toEqual(await seller.getImage('fixture1'));
  });
});
