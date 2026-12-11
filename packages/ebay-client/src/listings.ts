import { z } from 'zod';
import { invalidInput, invalidResponse } from './errors.ts';
import type { RequestOptions } from './client.ts';

export const EBAY_SCOPE_SELL_LISTING = 'https://api.ebay.com/oauth/api_scope/sell.listing';
export const EBAY_SCOPE_SELL_LISTING_READ = 'https://api.ebay.com/oauth/api_scope/sell.listing.read';
const id = z.string().regex(/^\d{1,30}$/);
const sku = z.string().trim().min(1).max(50);
const price = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/)
  .refine((v) => /[1-9]/.test(v));
const image = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine((v) => {
    const u = new URL(v);
    return !u.username && !u.password;
  });
const create = z.strictObject({
  idempotencyKey: z.string().regex(/^[a-fA-F0-9]{32}$/),
  sku,
  title: z.string().min(1).max(80),
  description: z.string().min(1).max(500000),
  categoryId: id,
  conditionId: id,
  aspects: z
    .array(z.strictObject({ name: z.string().min(1).max(100), values: z.array(z.string().min(1).max(200)).min(1).max(50) }))
    .max(100),
  imageUrls: z.array(image).min(1).max(24),
  quantity: z.int().min(1).max(2147483647),
  price,
  location: z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/), postalCode: z.string().min(1).max(32) }),
  policyIds: z.strictObject({ payment: id, fulfillment: id, return: id })
});
const patch = create
  .pick({ title: true, description: true, imageUrls: true, categoryId: true, conditionId: true, aspects: true })
  .partial()
  .extend({
    listingId: id,
    item: z
      .strictObject({ sku, price: price.optional(), quantity: z.int().min(0).max(2147483647).optional() })
      .refine((i) => i.price !== undefined || i.quantity !== undefined)
      .optional()
  })
  .refine((v) => Object.entries(v).some(([key, value]) => key !== 'listingId' && value !== undefined));
const end = z.strictObject({
  listingId: id,
  reason: z.enum(['ERROR_IN_LISTING', 'ERROR_IN_PRICE', 'LOST', 'NOT_AVAILABLE'])
});
export type EbayListingCreateInput = z.input<typeof create>;
export type EbayListingRevisionInput = z.input<typeof patch>;
export type EbayListingEndInput = z.input<typeof end>;
export type EbayListingState = 'active' | 'ended' | 'scheduled';
const issue = z.object({ violationCode: z.string(), inputPath: z.array(z.string()) });
const warning = z.object({ warningCode: z.string() });
const decimal = z.string().regex(/^-?\d+(?:\.\d+)?$/);
const amount = z.object({ value: decimal, currency: z.string().nullable() });
const fee = z.object({ listingFeeType: z.string().nullable(), feeAmount: amount.nullable() });
export interface EbayListingOperationResult {
  outcome: 'executed' | 'validated' | 'rejected';
  listingId: string | null;
  warningCodes: string[];
  errorCode: string | null;
  violations: { code: string; path: string[] }[];
  fees: { type: string | null; amount: string | null; currency: string | null }[];
}
type GraphCall = (
  access: 'read' | 'write',
  operation: string,
  document: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<Record<string, unknown>>;
function input<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw invalidInput('invalid eBay listing operation input');
  return r.data;
}
function response<S extends z.ZodType>(op: string, schema: S, value: unknown): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw invalidResponse(op, 'unexpected eBay listing result');
  return r.data;
}
const observedPolicy = z.object({ businessPolicyId: id }).nullable();
const listing = z.object({
  listingId: id,
  marketplace: z.string().nullable(),
  items: z.array(
    z.object({
      sku: z.string().nullable(),
      itemTerms: z
        .object({
          availability: z.object({ quantityAvailable: z.int().nullable() }).nullable(),
          pricingTerms: z.object({ fixedPrice: z.object({ original: amount.nullable() }).nullable() }).nullable()
        })
        .nullable()
    })
  ),
  sellerProduct: z
    .object({
      title: z.string().nullable(),
      description: z.string().nullable(),
      aspects: z.array(z.object({ name: z.string(), values: z.array(z.string()) })).nullable(),
      images: z
        .array(z.object({ ebayImageUrl: image.nullable(), externalImageUrl: image.nullable(), order: z.int().nullable() }))
        .nullable(),
      categories: z.object({ primaryCategory: z.object({ categoryId: id }) }).nullable(),
      itemCondition: z.object({ itemConditionId: id }).nullable()
    })
    .nullable(),
  listingTerms: z
    .object({
      listingPaymentTerms: z.object({ businessPolicy: observedPolicy }).nullable(),
      listingReturnTerms: z.object({ businessPolicy: observedPolicy }).nullable(),
      listingFulfillmentTerms: z
        .object({
          shippingTerms: z
            .object({ shippingBusinessPolicy: z.object({ businessPolicy: observedPolicy }).nullable() })
            .nullable()
        })
        .nullable(),
      lifecycleTerms: z.object({ listingStatus: z.string().nullable() }).nullable()
    })
    .nullable()
});
const fields =
  'listingId marketplace items { sku itemTerms { availability { quantityAvailable } pricingTerms { fixedPrice { original { value currency } } } } } sellerProduct { title description aspects { name values } images { ebayImageUrl externalImageUrl order } categories { primaryCategory { categoryId } } itemCondition { itemConditionId } } listingTerms { lifecycleTerms { listingStatus } listingPaymentTerms { businessPolicy { businessPolicyId } } listingReturnTerms { businessPolicy { businessPolicyId } } listingFulfillmentTerms { shippingTerms { shippingBusinessPolicy { businessPolicy { businessPolicyId } } } } }';
const compactListing = (r: z.output<typeof listing>) => ({
  id: r.listingId,
  marketplace: r.marketplace,
  status: r.listingTerms?.lifecycleTerms?.listingStatus ?? null,
  title: r.sellerProduct?.title ?? null,
  description: r.sellerProduct?.description ?? null,
  categoryId: r.sellerProduct?.categories?.primaryCategory.categoryId ?? null,
  conditionId: r.sellerProduct?.itemCondition?.itemConditionId ?? null,
  aspects: r.sellerProduct?.aspects ?? null,
  images: r.sellerProduct?.images ?? null,
  policyIds: {
    payment: r.listingTerms?.listingPaymentTerms?.businessPolicy?.businessPolicyId ?? null,
    return: r.listingTerms?.listingReturnTerms?.businessPolicy?.businessPolicyId ?? null,
    fulfillment:
      r.listingTerms?.listingFulfillmentTerms?.shippingTerms?.shippingBusinessPolicy?.businessPolicy?.businessPolicyId ??
      null
  },
  items: r.items.map((i) => ({
    sku: i.sku,
    quantity: i.itemTerms?.availability?.quantityAvailable ?? null,
    price: i.itemTerms?.pricingTerms?.fixedPrice?.original ?? null
  }))
});
export type EbayObservedListing = ReturnType<typeof compactListing>;
export function createListingMethods(marketplace: string, call: GraphCall) {
  async function mutation(
    name: 'createListing' | 'updateListing' | 'endListing',
    mode: 'VALIDATE' | 'EXECUTE',
    payload: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<EbayListingOperationResult> {
    const prefix = name.charAt(0).toUpperCase() + name.slice(1);
    const fees = 'listingFees { listingFeeType feeAmount { value currency } }';
    const warnings = 'warnings { warningCode }';
    const selection = `__typename ... on ${prefix}Success { listing { listingId } ${warnings} ${name === 'endListing' ? '' : fees} }
      ${name === 'endListing' ? '' : `... on ${prefix}ValidationSuccess { ${warnings} ${fees} }`}
      ... on ${prefix}ValidationError { errorCode violations { violationCode inputPath } ${warnings} }`;
    const data = await call(
      'write',
      name,
      `mutation ${prefix}($input:${prefix}Input!){ ${name}(input:$input){${selection}} }`,
      { input: payload },
      signal
    );
    const r = response(
      name,
      z.object({ __typename: z.string(), warnings: z.array(warning).nullish(), listingFees: z.array(fee).nullish() }),
      data[name]
    );
    const common = {
      warningCodes: (r.warnings ?? []).map((w) => w.warningCode),
      fees: (r.listingFees ?? []).map((f) => ({
        type: f.listingFeeType,
        amount: f.feeAmount?.value ?? null,
        currency: f.feeAmount?.currency ?? null
      }))
    };
    if (r.__typename === prefix + 'ValidationError') {
      const e = response(name, z.object({ errorCode: z.string(), violations: z.array(issue) }), data[name]);
      return {
        ...common,
        outcome: 'rejected',
        listingId: null,
        errorCode: e.errorCode,
        violations: e.violations.map((v) => ({ code: v.violationCode, path: v.inputPath }))
      };
    }
    if (mode === 'VALIDATE' && r.__typename === prefix + 'ValidationSuccess')
      return { ...common, outcome: 'validated', listingId: null, errorCode: null, violations: [] };
    if (mode === 'EXECUTE' && r.__typename === prefix + 'Success') {
      const listingId = response(name, z.object({ listing: z.object({ listingId: id }) }), data[name]).listing.listingId;
      if (name !== 'createListing' && (payload.listingIdentifier as { listingId: string }).listingId !== listingId)
        throw invalidResponse(name, 'unexpected listing identity in mutation response');
      return { ...common, outcome: 'executed', listingId, errorCode: null, violations: [] };
    }
    throw invalidResponse(name, 'unconfirmed eBay listing operation outcome');
  }
  const sendCreate = (value: EbayListingCreateInput, mode: 'VALIDATE' | 'EXECUTE', o?: RequestOptions) => {
    const v = input(create, value);
    return mutation(
      'createListing',
      mode,
      {
        marketplace,
        sku: v.sku,
        idempotencyKey: v.idempotencyKey,
        inventoryTrackingBySku: true,
        options: { operationMode: mode },
        listingItems: {
          items: [
            {
              sku: v.sku,
              itemTerms: { availability: { quantityAvailable: v.quantity }, pricingTerms: { fixedPrice: v.price } }
            }
          ]
        },
        product: {
          title: v.title,
          description: v.description,
          categories: { primaryCategoryId: v.categoryId },
          itemCondition: { conditionId: v.conditionId },
          aspects: v.aspects,
          imageUrls: v.imageUrls
        },
        listingTerms: {
          listingFormat: 'FIXED_PRICE',
          lifecycleTerms: { listingDurationInDays: 'GTC' },
          itemLocation: v.location,
          paymentTerms: { businessPolicyId: v.policyIds.payment },
          returnTerms: { businessPolicyId: v.policyIds.return },
          fulfillmentTerms: { shippingTerms: { businessPolicy: { businessPolicyId: v.policyIds.fulfillment } } }
        }
      },
      o?.signal
    );
  };
  const revise = (value: EbayListingRevisionInput, mode: 'VALIDATE' | 'EXECUTE', o?: RequestOptions) => {
    const { listingId, item, categoryId, conditionId, ...fields } = input(patch, value);
    const product = {
      ...fields,
      ...(categoryId ? { categories: { primaryCategoryId: categoryId } } : {}),
      ...(conditionId ? { itemCondition: { conditionId } } : {})
    };
    const listingItems = item
      ? {
          items: [
            {
              sku: item.sku,
              itemTerms: {
                ...(item.price !== undefined ? { pricingTerms: { fixedPrice: item.price } } : {}),
                ...(item.quantity !== undefined ? { availability: { quantityAvailable: item.quantity } } : {})
              }
            }
          ]
        }
      : undefined;
    return mutation(
      'updateListing',
      mode,
      {
        marketplace,
        listingIdentifier: { listingId },
        ...(Object.keys(product).length ? { product } : {}),
        ...(listingItems ? { listingItems } : {}),
        options: { operationMode: mode }
      },
      o?.signal
    );
  };
  return {
    validateCreate: (v: EbayListingCreateInput, o?: RequestOptions) => sendCreate(v, 'VALIDATE', o),
    create: (v: EbayListingCreateInput, o?: RequestOptions) => sendCreate(v, 'EXECUTE', o),
    validateRevision: (v: EbayListingRevisionInput, o?: RequestOptions) => revise(v, 'VALIDATE', o),
    revise: (v: EbayListingRevisionInput, o?: RequestOptions) => revise(v, 'EXECUTE', o),
    end: (value: EbayListingEndInput, o?: RequestOptions) => {
      const v = input(end, value);
      return mutation(
        'endListing',
        'EXECUTE',
        { listingIdentifier: { listingId: v.listingId }, endListingReason: v.reason },
        o?.signal
      );
    },
    async get(listingId: string, o?: RequestOptions) {
      input(id, listingId);
      const op = 'sellerListings';
      const data = await call(
        'read',
        op,
        `query Detail($input:SellerListingsInput!){sellerListings(input:$input){__typename ... on ListingsSuccess {listings {__typename ... on ListingSuccess { listingId listing {${fields}} }}}}}`,
        { input: { listings: [{ listingId }] } },
        o?.signal
      );
      const r = response(
        op,
        z.object({
          __typename: z.literal('ListingsSuccess'),
          listings: z.array(z.object({ __typename: z.literal('ListingSuccess'), listingId: id, listing })).length(1)
        }),
        data[op]
      ).listings[0]!;
      if (r.listingId !== listingId || r.listing.listingId !== listingId || r.listing.marketplace !== marketplace)
        throw invalidResponse(op, 'eBay listing identity mismatch');
      return compactListing(r.listing);
    },
    async searchSku(
      value: string,
      state: EbayListingState,
      pageToken?: { cursor: string; index: number },
      o?: RequestOptions
    ) {
      input(sku, value);
      input(z.enum(['active', 'ended', 'scheduled']), state);
      if (pageToken !== undefined)
        input(z.strictObject({ cursor: z.string().min(1).max(2048), index: z.int().min(1).max(199) }), pageToken);
      const op = 'sellerListingSearch',
        field = state + 'Listings',
        arg = 'Seller' + state.charAt(0).toUpperCase() + state.slice(1) + 'ListingSearchInput';
      const data = await call(
        'read',
        op,
        `query Search($input:${arg}!){ sellerListingSearch { page:${field}(searchInput:$input){ __typename ... on SellerListings { listings { listingId listing { ${fields} } } pagination { nextCursor totalElements } } } } }`,
        {
          input: {
            filters: { skus: [value], marketplaces: [marketplace] },
            pagination: pageToken ? { pageCursor: pageToken.cursor, pageIndex: pageToken.index } : { maxPageSize: 50 }
          }
        },
        o?.signal
      );
      const { page } = response(
        op,
        z.object({
          page: z.object({
            __typename: z.literal('SellerListings'),
            listings: z.array(z.object({ listingId: id, listing })),
            pagination: z.object({ nextCursor: z.string().nullable(), totalElements: z.int().nullable() })
          })
        }),
        data[op]
      );
      if (
        page.listings.some(
          (x) =>
            x.listingId !== x.listing.listingId ||
            x.listing.marketplace !== marketplace ||
            !x.listing.items.some((i) => i.sku === value)
        ) ||
        (pageToken && page.pagination.nextCursor === pageToken.cursor)
      )
        throw invalidResponse(op, 'eBay returned an inconsistent listing search page');
      return {
        listings: page.listings.map((x) => compactListing(x.listing)),
        nextPage: page.pagination.nextCursor
          ? { cursor: page.pagination.nextCursor, index: (pageToken?.index ?? 0) + 1 }
          : null,
        total: page.pagination.totalElements
      };
    }
  };
}
export type EbayListingMethods = ReturnType<typeof createListingMethods>;
