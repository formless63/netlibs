import { describe, expect, it } from 'bun:test';

import {
  createConsentState,
  EBAY_SCOPE_BASE,
  EBAY_SCOPE_SELL_FULFILLMENT_READONLY,
  EbayError,
  parseEbayUserToken,
  tokenRefreshAt,
  userTokenNeedsRefresh,
  verifyConsentState,
  type EbayUserToken
} from '../src/index.ts';
import { createEbayClientWithTransport } from '../src/client.ts';
import { createRateBudget, type FetchLike } from '@formless63/provider-http';
import {
  ACCESS,
  APP_TOKEN,
  appGranted,
  CLIENT_ID,
  CLIENT_SECRET,
  CODE,
  json,
  leaks,
  NEW_ACCESS,
  NOW,
  REFRESH,
  RU_NAME,
  setup,
  summary,
  userToken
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

const form = (body: string | undefined) => Object.fromEntries(new URLSearchParams(body ?? ''));

describe('configuration', () => {
  it('requires an explicit environment and header-safe credentials', async () => {
    const make = (extra: Record<string, unknown>) => () =>
      setup([], extra as never);
    expect((await caught(make({ environment: undefined }))).kind).toBe('invalid_input');
    expect((await caught(make({ environment: 'staging' }))).kind).toBe('invalid_input');
    expect((await caught(make({ clientSecret: 'bad\nsecret' }))).kind).toBe('invalid_input');
    expect((await caught(make({ marketplaceId: 'US' }))).kind).toBe('invalid_input');
  });
});

describe('consent URL', () => {
  it('builds the sandbox authorize URL with the RuName as redirect_uri, and makes no request', () => {
    const { client, calls } = setup([]);
    const url = new URL(
      client.consentUrl({ state: 'opaque-state', scopes: [EBAY_SCOPE_BASE, EBAY_SCOPE_SELL_FULFILLMENT_READONLY], prompt: 'login' })
    );
    expect(url.origin + url.pathname).toBe('https://auth.sandbox.ebay.com/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(RU_NAME);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe(`${EBAY_SCOPE_BASE} ${EBAY_SCOPE_SELL_FULFILLMENT_READONLY}`);
    expect(url.searchParams.get('state')).toBe('opaque-state');
    expect(url.searchParams.get('prompt')).toBe('login');
    expect(url.toString()).not.toContain(CLIENT_SECRET);
    expect(calls).toHaveLength(0);
  });

  it('uses the production host in production and refuses bad input', async () => {
    const { client } = setup([], { environment: 'production' });
    expect(new URL(client.consentUrl({ state: 's' })).origin).toBe('https://auth.ebay.com');
    expect((await caught(() => client.consentUrl({ state: '' }))).kind).toBe('invalid_input');
    expect((await caught(() => client.consentUrl({ state: 's', scopes: [] }))).kind).toBe('invalid_input');
    expect((await caught(() => client.consentUrl({ state: 's', scopes: ['https://evil.example.com/scope'] }))).kind).toBe('invalid_input');
    const { client: noRu } = setup([], { ruName: undefined } as never);
    expect((await caught(() => noRu.consentUrl({ state: 's' }))).kind).toBe('invalid_input');
  });
});

describe('consent state', () => {
  it('round-trips and binds the state to its subject', async () => {
    const state = await createConsentState('account-42');
    expect(state.state).not.toContain(state.nonce);
    expect(await verifyConsentState(state.state, state.nonce)).toEqual({ binding: 'account-42' });
    const tampered = state.state.replace('account-42', 'account-43');
    expect((await caught(verifyConsentState(tampered, state.nonce))).kind).toBe('invalid_input');
    expect((await caught(verifyConsentState(state.state, 'other-nonce'))).kind).toBe('invalid_input');
    expect((await caught(verifyConsentState(null, state.nonce))).kind).toBe('invalid_input');
    expect((await caught(createConsentState('a.b'))).kind).toBe('invalid_input');
  });
});

describe('authorization code exchange', () => {
  it('posts a form with HTTP Basic client auth and returns an absolute-time token', async () => {
    const { client, calls } = setup([
      json({ access_token: ACCESS, expires_in: 7200, refresh_token: REFRESH, refresh_token_expires_in: 47304000, token_type: 'User Access Token', extra: 1 })
    ]);
    const token = await client.exchangeCode({ code: CODE, scopes: [EBAY_SCOPE_BASE] });
    expect(token).toEqual({
      accessToken: ACCESS,
      accessTokenExpiresAt: new Date(NOW + 7200_000).toISOString(),
      refreshToken: REFRESH,
      refreshTokenExpiresAt: new Date(NOW + 47304000_000).toISOString(),
      scopes: [EBAY_SCOPE_BASE]
    });
    const call = calls[0]!;
    expect(call.url.toString()).toBe('https://api.sandbox.ebay.com/identity/v1/oauth2/token');
    expect(call.init.method).toBe('POST');
    expect(call.init.redirect).toBe('error');
    expect(call.init.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call.init.headers['authorization']).toBe(`Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
    expect(Object.keys(call.init.headers).some((name) => name.startsWith('x-ebay-client'))).toBe(false);
    expect(form(call.init.body)).toEqual({ grant_type: 'authorization_code', code: CODE, redirect_uri: RU_NAME });
    expect(call.url.search).toBe('');
  });

  it('maps a refused code to unauthorized without echoing secrets', async () => {
    const { client } = setup([json({ error: 'invalid_grant', error_description: `code ${CODE} is expired` }, 400)]);
    const error = await caught(client.exchangeCode({ code: CODE }));
    expect(error.kind).toBe('unauthorized');
    expect(error.providerCode).toBe('invalid_grant');
    expect(error.operation).toBe('oauth.exchangeCode');
    expect(error.message).toContain('[redacted]');
  });

  it('refuses a token answer without a usable access token', async () => {
    const { client } = setup([json({ access_token: 'has space', expires_in: 7200, refresh_token: REFRESH })]);
    expect((await caught(client.exchangeCode({ code: CODE }))).kind).toBe('invalid_response');
    const { client: second } = setup([json({ access_token: ACCESS, expires_in: 7200 })]);
    expect((await caught(second.exchangeCode({ code: CODE }))).kind).toBe('invalid_response');
  });
});

describe('user token lifecycle', () => {
  it('validates stored tokens without echoing them', async () => {
    expect(parseEbayUserToken(userToken())).toEqual(userToken());
    const error = await caught(() => parseEbayUserToken({ ...userToken(), accessToken: `${ACCESS}\n`, scopes: [] }));
    expect(error.kind).toBe('invalid_input');
    expect(error.detail['fields']).toEqual(['accessToken', 'scopes']);
  });

  it('decides refreshes with a skew and reports when to refresh', () => {
    const token = userToken({ accessTokenExpiresAt: new Date(NOW + 4 * 60_000).toISOString() });
    expect(userTokenNeedsRefresh(token, { now: NOW })).toBe(true);
    expect(userTokenNeedsRefresh(token, { now: NOW, skewMs: 60_000 })).toBe(false);
    expect(tokenRefreshAt(token, 60_000).toISOString()).toBe(new Date(NOW + 3 * 60_000).toISOString());
  });

  it('refreshes with the consented scopes, carries the refresh token forward and tells the caller first', async () => {
    const { client, calls } = setup([json({ access_token: NEW_ACCESS, expires_in: 7200, token_type: 'User Access Token' })]);
    const stored: EbayUserToken[] = [];
    const user = client.forUser({ token: userToken(), onTokenRefreshed: (token) => void stored.push(token) });
    const next = await user.refresh();
    expect(form(calls[0]!.init.body)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH,
      scope: userToken().scopes.join(' ')
    });
    expect(next.accessToken).toBe(NEW_ACCESS);
    expect(next.refreshToken).toBe(REFRESH);
    expect(next.refreshTokenExpiresAt).toBe(userToken().refreshTokenExpiresAt);
    expect(stored).toEqual([next]);
    expect(user.currentToken()).toEqual(next);
  });

  it('shares one refresh between concurrent calls on an expired token', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const ordersBody = json({ orders: [], total: 0, offset: 0, limit: 50 });
    const { client, calls } = setup([
      async () => {
        await gate;
        return new Response(JSON.stringify({ access_token: NEW_ACCESS, expires_in: 7200 }));
      },
      ordersBody,
      ordersBody,
      ordersBody
    ]);
    let refreshed = 0;
    const user = client.forUser({
      token: userToken({ accessTokenExpiresAt: new Date(NOW - 1000).toISOString() }),
      onTokenRefreshed: () => void (refreshed += 1)
    });
    const pending = Promise.all([user.getOrders(), user.getOrders(), user.getOrders()]);
    await Bun.sleep(5);
    release();
    await pending;
    expect(refreshed).toBe(1);
    expect(calls.filter((call) => call.url.pathname.endsWith('/oauth2/token'))).toHaveLength(1);
    for (const call of calls.slice(1)) expect(call.init.headers['authorization']).toBe(`Bearer ${NEW_ACCESS}`);
  });

  it('refreshes once and repeats a read that eBay refused with 401', async () => {
    const { client, calls } = setup([
      json({ errors: [{ errorId: 1001, message: 'Invalid access token' }] }, 401),
      json({ access_token: NEW_ACCESS, expires_in: 7200 }),
      json({ orders: [], total: 0, offset: 0, limit: 50 })
    ]);
    const user = client.forUser({ token: userToken() });
    expect((await user.getOrders()).orders).toEqual([]);
    expect(calls.map((call) => call.url.pathname)).toEqual([
      '/sell/fulfillment/v1/order',
      '/identity/v1/oauth2/token',
      '/sell/fulfillment/v1/order'
    ]);
  });

  it('asks for consent again when the refresh token expired, without a request', async () => {
    const { client, calls } = setup([]);
    const user = client.forUser({
      token: userToken({ accessTokenExpiresAt: new Date(NOW - 1).toISOString(), refreshTokenExpiresAt: new Date(NOW - 1).toISOString() })
    });
    const error = await caught(user.getOrders());
    expect(error.kind).toBe('unauthorized');
    expect(error.code).toBe('consent_required');
    expect(calls).toHaveLength(0);
  });

  it('turns a refused refresh (invalid_grant) into consent_required', async () => {
    const { client } = setup([json({ error: 'invalid_grant', error_description: `the refresh token ${REFRESH} is revoked` }, 400)]);
    const error = await caught(client.refreshUserToken(userToken()));
    expect(error.kind).toBe('unauthorized');
    expect(error.code).toBe('consent_required');
  });

  it('keeps the previous token when the caller cannot store the refreshed one, and offers it again', async () => {
    const NEXT_ACCESS = 'synthetic-user-access-0008';
    const { client, calls } = setup([
      json({ access_token: NEW_ACCESS, expires_in: 7200 }),
      json({ access_token: NEXT_ACCESS, expires_in: 7200 }),
      json({ orders: [], total: 0 })
    ]);
    const offered: string[] = [];
    let storageUp = false;
    const user = client.forUser({
      token: userToken({ accessTokenExpiresAt: new Date(NOW).toISOString() }),
      onTokenRefreshed: async (token) => {
        offered.push(token.accessToken);
        if (!storageUp) throw new Error(`storage down holding ${token.accessToken}`);
      }
    });
    const error = await user.getOrders().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EbayError);
    expect((error as EbayError).code).toBe('token_store_failed');
    expect((error as EbayError).message).not.toContain('storage down');
    expect(leaks(error)).toEqual([]);
    expect(leaks((error as EbayError).toJSON())).toEqual([]);
    // The unstored token was not adopted.
    expect(user.currentToken().accessToken).toBe(ACCESS);
    storageUp = true;
    await user.getOrders();
    expect(offered).toEqual([NEW_ACCESS, NEXT_ACCESS]);
    expect(user.currentToken().accessToken).toBe(NEXT_ACCESS);
    expect(calls[2]!.init.headers['authorization']).toBe(`Bearer ${NEXT_ACCESS}`);
  });
});

describe('application token', () => {
  it('shares one exchange between concurrent searches and reuses it until near expiry', async () => {
    const page = json({ itemSummaries: [summary(1)], total: 1, offset: 0, limit: 50 });
    const { client, calls } = setup([appGranted(), page, page, page]);
    await Promise.all([
      client.searchListings({ query: 'widget' }),
      client.searchListings({ query: 'widget' }),
      client.searchListings({ query: 'widget' })
    ]);
    const tokenCalls = calls.filter((call) => call.url.pathname === '/identity/v1/oauth2/token');
    expect(tokenCalls).toHaveLength(1);
    expect(form(tokenCalls[0]!.init.body)).toEqual({ grant_type: 'client_credentials', scope: EBAY_SCOPE_BASE });
    for (const call of calls.slice(1)) {
      expect(call.init.headers['authorization']).toBe(`Bearer ${APP_TOKEN}`);
      expect(call.init.headers['x-ebay-c-marketplace-id']).toBe('EBAY_US');
    }
  });

  it('exchanges again when the token is about to expire', async () => {
    let now = NOW;
    const page = json({ itemSummaries: [], total: 0 });
    const { client, calls } = setup([appGranted(APP_TOKEN, 120), page, appGranted('synthetic-app-token-0008'), page], { now: () => now });
    await client.searchListings({ query: 'widget' });
    now += 61_000;
    await client.searchListings({ query: 'widget' });
    expect(calls.filter((call) => call.url.pathname === '/identity/v1/oauth2/token')).toHaveLength(2);
    expect(calls[3]!.init.headers['authorization']).toBe('Bearer synthetic-app-token-0008');
  });

  it('exchanges once more when eBay refuses the token, then gives up', async () => {
    const refused = json({ errors: [{ errorId: 1001, message: `token ${APP_TOKEN} invalid` }] }, 401);
    const { client } = setup([appGranted(), refused, appGranted('synthetic-app-token-0009'), refused]);
    const error = await caught(client.searchListings({ query: 'widget' }));
    expect(error.kind).toBe('unauthorized');
    expect(error.providerCode).toBe('1001');
  });

  it('reports only the expiry of the application token', async () => {
    const { client } = setup([appGranted()]);
    const info = await client.checkApplicationToken();
    expect(info).toEqual({ expiresAt: new Date(NOW + 7200_000).toISOString() });
    expect(leaks(info)).toEqual([]);
  });

  it('holds a bounded set of credentials for redaction, however many users and renewals it sees', async () => {
    // A long-lived client serving many users must not accumulate every token it ever saw.
    let issued = 0;
    const fetch: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      issued += 1;
      const body =
        path === '/identity/v1/oauth2/token'
          ? { access_token: `synthetic-rotating-token-${issued}`, expires_in: 1 }
          : path.startsWith('/sell/')
            ? { errors: [{ errorId: 1001, message: 'refused' }] }
            : { itemSummaries: [], total: 0 };
      return new Response(JSON.stringify(body), { status: path.startsWith('/sell/') ? 403 : 200 });
    };
    let now = NOW;
    const { client, transport } = createEbayClientWithTransport({
      environment: 'sandbox',
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      fetch,
      now: () => now,
      rateBudget: createRateBudget({ capacity: 10_000, refillPerSecond: 10_000 })
    });
    const before = transport.secretCount();
    for (let round = 0; round < 200; round += 1) {
      now += 120_000;
      await client.searchListings({ query: 'widget' });
      const user = client.forUser({
        token: userToken({ accessToken: `synthetic-user-${round}`, refreshToken: `synthetic-refresh-${round}`, accessTokenExpiresAt: new Date(now).toISOString() })
      });
      await user.getOrders().catch(() => undefined);
    }
    expect(before).toBe(2);
    expect(transport.secretCount()).toBeLessThanOrEqual(4);
  });

  it('keeps a user\'s own tokens out of that user\'s errors', async () => {
    const { client } = setup([json({ errors: [{ errorId: 1100, message: `denied for ${ACCESS} / ${REFRESH}` }] }, 403)]);
    const error = await caught(client.forUser({ token: userToken() }).getOrders());
    expect(error.kind).toBe('forbidden');
    expect(error.message).toContain('[redacted]');
  });

  it('maps a refused keyset to unauthorized and keeps the secret out', async () => {
    const { client } = setup([json({ error: 'invalid_client', error_description: `client authentication failed for ${CLIENT_SECRET}` }, 401)]);
    const error = await caught(client.checkApplicationToken());
    expect(error.kind).toBe('unauthorized');
    expect(error.message).toContain('[redacted]');
  });
});
