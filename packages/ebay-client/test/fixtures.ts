/**
 * Synthetic eBay answers. Every seller, buyer, item and amount is invented; shapes follow eBay's
 * published API references. Nothing here was captured from a real account.
 */
import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';

import { createEbayClient, type EbayClientOptions, type EbayUserToken } from '../src/index.ts';

export const CLIENT_ID = 'synthetic-client-id-0001';
export const CLIENT_SECRET = 'synthetic-client-secret-0002';
export const RU_NAME = 'Synthetic_Shop-SynthApp-SBX-abcdef';
export const APP_TOKEN = 'synthetic-app-token-0003';
export const ACCESS = 'synthetic-user-access-0004';
export const REFRESH = 'synthetic-user-refresh-0005';
export const NEW_ACCESS = 'synthetic-user-access-0006';
export const CODE = 'synthetic-auth-code-0007';
export const SECRETS = [CLIENT_SECRET, APP_TOKEN, ACCESS, REFRESH, NEW_ACCESS, CODE, btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)];

export const NOW = Date.parse('2026-06-01T12:00:00.000Z');

export function userToken(overrides: Partial<EbayUserToken> = {}): EbayUserToken {
  return {
    accessToken: ACCESS,
    accessTokenExpiresAt: '2026-06-01T14:00:00.000Z',
    refreshToken: REFRESH,
    refreshTokenExpiresAt: '2027-12-01T00:00:00.000Z',
    scopes: ['https://api.ebay.com/oauth/api_scope', 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly'],
    ...overrides
  };
}

export type Reply =
  | { status?: number; body?: unknown; text?: string; headers?: Record<string, string> }
  | ((url: URL, init: FetchInit) => Response | Promise<Response>);

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Reply => ({ status, body, headers });
export const xml = (text: string, status = 200): Reply => ({ status, text, headers: { 'content-type': 'text/xml' } });
export const appGranted = (token = APP_TOKEN, expiresIn = 7200): Reply =>
  json({ access_token: token, expires_in: expiresIn, token_type: 'Application Access Token' });

export interface Call {
  url: URL;
  init: FetchInit;
}

/** A client over a scripted fetch: each request takes the next reply, or the route's reply. */
export function setup(replies: Reply[], extra: Partial<EbayClientOptions> = {}) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (typeof reply === 'function') return reply(parsed, init);
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  };
  const client = createEbayClient({
    environment: 'sandbox',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    ruName: RU_NAME,
    fetch,
    now: () => NOW,
    rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }),
    ...extra
  });
  return { client, calls, replies };
}

/** Fails the test when any synthetic secret appears in the value's serialized form. */
export function leaks(value: unknown): string[] {
  const text = typeof value === 'string' ? value : `${String(value)} ${JSON.stringify(value)}`;
  return SECRETS.filter((secret) => text.includes(secret) || text.includes(encodeURIComponent(secret)));
}

export function summary(index: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    itemId: `v1|1100000000${index}|0`,
    legacyItemId: `1100000000${index}`,
    title: `Synthetic brass widget ${index}`,
    price: { value: '19.90', currency: 'USD' },
    itemWebUrl: `https://www.example.com/itm/1100000000${index}`,
    seller: { username: 'example_seller_one', feedbackPercentage: '99.8', feedbackScore: 1234 },
    condition: 'Used',
    conditionId: '3000',
    leafCategoryIds: ['12345'],
    buyingOptions: ['FIXED_PRICE', 'BEST_OFFER'],
    itemCreationDate: '2026-05-30T08:00:00.000Z',
    itemEndDate: '2026-06-29T08:00:00.000Z',
    listingMarketplaceId: 'EBAY_US',
    shippingOptions: [{ shippingCost: { value: '4.05', currency: 'USD' } }],
    aFieldEbayAddedLater: { anything: true },
    ...extra
  };
}

export function order(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    orderId: '11-00001-00001',
    legacyOrderId: '110000000001-0',
    creationDate: '2026-05-20T10:00:00.000Z',
    lastModifiedDate: '2026-05-22T10:00:00.000Z',
    orderFulfillmentStatus: 'FULFILLED',
    orderPaymentStatus: 'PARTIALLY_REFUNDED',
    sellerId: 'example_seller_one',
    salesRecordReference: '1001',
    buyer: {
      username: 'example_buyer_one',
      buyerRegistrationAddress: {
        fullName: 'Example Person',
        email: 'buyer@example.com',
        primaryPhone: { phoneNumber: '+1 518 555 0142' },
        contactAddress: { addressLine1: '1 Example Way', city: 'Exampleton', stateOrProvince: 'NY', postalCode: '00000', countryCode: 'US' }
      },
      taxIdentifier: { taxpayerId: 'EXAMPLE-TAX-ID' }
    },
    cancelStatus: { cancelState: 'NONE_REQUESTED', cancelRequests: [] },
    pricingSummary: {
      priceSubtotal: { value: '50.00', currency: 'USD' },
      priceDiscount: { value: '-5.00', currency: 'USD' },
      deliveryCost: { value: '5.00', currency: 'USD' },
      tax: { value: '4.00', currency: 'USD' },
      total: { value: '54.00', currency: 'USD' }
    },
    totalMarketplaceFee: { value: '7.13', currency: 'USD' },
    totalFeeBasisAmount: { value: '54.00', currency: 'USD' },
    paymentSummary: {
      totalDueSeller: { value: '46.87', currency: 'USD' },
      payments: [
        { paymentStatus: 'PAID', paymentDate: '2026-05-20T10:01:00.000Z', amount: { value: '54.00', currency: 'USD' } }
      ],
      refunds: [
        { refundId: '5000000001', refundStatus: 'REFUNDED', refundDate: '2026-05-22T09:00:00.000Z', amount: { value: '10.10', currency: 'USD' } },
        { refundId: '5000000002', refundStatus: 'REFUNDED', refundDate: '2026-05-22T09:30:00.000Z', amount: { value: '0.20', currency: 'USD' } },
        { refundId: '5000000003', refundStatus: 'PENDING', amount: { value: '3.00', currency: 'USD' } }
      ]
    },
    fulfillmentStartInstructions: [
      {
        shippingStep: {
          shipTo: {
            fullName: 'Example Person',
            email: 'buyer@example.com',
            contactAddress: { addressLine1: '1 Example Way', city: 'Exampleton', stateOrProvince: 'NY', postalCode: '00000', countryCode: 'us' }
          }
        }
      }
    ],
    lineItems: [
      {
        lineItemId: '20000000001',
        legacyItemId: '110000000001',
        legacyVariationId: '0',
        sku: 'SKU-WIDGET',
        title: 'Synthetic brass widget',
        quantity: 3,
        soldFormat: 'FIXED_PRICE',
        listingMarketplaceId: 'EBAY_US',
        lineItemFulfillmentStatus: 'FULFILLED',
        lineItemCost: { value: '50.00', currency: 'USD' },
        discountedLineItemCost: { value: '45.00', currency: 'USD' },
        total: { value: '54.00', currency: 'USD' },
        deliveryCost: { shippingCost: { value: '5.00', currency: 'USD' } },
        taxes: [{ taxType: 'STATE_SALES_TAX', amount: { value: '4.00', currency: 'USD' } }],
        ebayCollectAndRemitTaxes: [{ taxType: 'STATE_SALES_TAX', amount: { value: '4.00', currency: 'USD' } }],
        refunds: [{ refundId: '5000000001', amount: { value: '10.10', currency: 'USD' }, refundDate: '2026-05-22T09:00:00.000Z' }],
        giftDetails: { recipientEmail: 'gift@example.com', message: 'hello' }
      }
    ],
    ...extra
  };
}

export function tradingAck(callName: string, inner: string, ack = 'Success'): string {
  return `<?xml version="1.0" encoding="UTF-8"?><${callName}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-06-01T12:00:00.000Z</Timestamp><Ack>${ack}</Ack><Version>1489</Version>${inner}</${callName}Response>`;
}

export function watchItem(id: string, price = '12.50'): string {
  return `<Item><ItemID>${id}</ItemID><Title>Synthetic lamp ${id} &amp; shade</Title><ListingType>FixedPriceItem</ListingType><ListingDetails><ViewItemURL>https://www.example.com/itm/${id}</ViewItemURL><EndTime>2026-06-10T00:00:00.000Z</EndTime></ListingDetails><Seller><UserID>example_seller_two</UserID></Seller><SellingStatus><CurrentPrice currencyID="USD">${price}</CurrentPrice></SellingStatus></Item>`;
}
