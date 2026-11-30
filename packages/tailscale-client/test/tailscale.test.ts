import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { createTailscaleClient, TailscaleError, TAILSCALE_OAUTH_TOKEN_PATH, type TailscaleOptions } from '../src/index.ts';

const TOKEN = 'synthetic-api-token-value-0001';
const CLIENT_ID = 'synthetic-client-id-0002';
const CLIENT_SECRET = 'synthetic-client-secret-0003';
const ACCESS = 'synthetic-access-token-0004';
const BASE = 'https://api.tailscale.example.invalid';
const SECRETS = [TOKEN, CLIENT_SECRET, ACCESS, 'second-access-token'];

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | (() => Response);
const devices = (rows: unknown[]): Reply => ({ body: { devices: rows } });
const fail = (status: number, message = 'nope'): Reply => ({ status, body: { message } });
const granted = (access = ACCESS, expiresIn = 3600): Reply => ({ body: { access_token: access, token_type: 'Bearer', expires_in: expiresIn } });
const device = (extra: Record<string, unknown> = {}) => ({
  id: '12345',
  nodeId: 'nodeABC123',
  name: 'web-01.example-tailnet.ts.net',
  hostname: 'web-01',
  addresses: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
  connectedToControl: true,
  os: 'linux',
  user: 'ops@example.com',
  authorized: true,
  tags: ['tag:server'],
  clientVersion: '1.80.0',
  updateAvailable: false,
  created: '2026-01-01T00:00:00Z',
  expires: '2026-07-01T00:00:00Z',
  keyExpiryDisabled: false,
  nodeKey: 'nodekey:not-to-be-copied',
  machineKey: 'mkey:not-to-be-copied',
  ...extra
});

type Extra = { [K in keyof TailscaleOptions]?: TailscaleOptions[K] | undefined };
function setup(replies: Reply[], extra: Extra = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (typeof reply === 'function') return reply();
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  };
  const client = createTailscaleClient({
    auth: { type: 'token', token: TOKEN },
    tailnet: 'example.com',
    baseUrl: BASE,
    fetch,
    rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }),
    ...(extra as Partial<TailscaleOptions>)
  });
  return { client, calls, path: (i: number) => calls[i]!.url.pathname };
}
const oauth = { auth: { type: 'oauth', clientId: CLIENT_ID, clientSecret: CLIENT_SECRET } } as const;

async function caught(promise: Promise<unknown>): Promise<TailscaleError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(TailscaleError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return error as TailscaleError;
}

describe('configuration', () => {
  it('requires https, a credential and a tailnet', () => {
    const at = (extra: Partial<TailscaleOptions>) => () => createTailscaleClient({ auth: { type: 'token', token: 't' }, ...extra });
    expect(at({})).not.toThrow();
    for (const baseUrl of ['http://api.tailscale.com', 'https://u:p@api.tailscale.com', 'https://a.example?x=1', 'https://a.example#f', 'nope']) {
      expect(at({ baseUrl })).toThrow(TailscaleError);
    }
    expect(at({ baseUrl: 'http://127.0.0.1:8080', allowLoopbackHttp: true })).not.toThrow();
    expect(at({ auth: { type: 'token', token: '' } })).toThrow(/API access token/);
    expect(at({ auth: { type: 'token', token: 'a\nb' } })).toThrow(/API access token/);
    expect(at({ auth: { type: 'oauth', clientId: 'id', clientSecret: '' } })).toThrow(/client secret/);
    expect(at({ auth: { type: 'oauth', clientId: '', clientSecret: 's' } })).toThrow(/client id/);
    expect(at({ tailnet: ' ' })).toThrow(/tailnet/);
  });
  it('defaults to the credential’s own tailnet', async () => {
    const { client, path } = setup([devices([])], { tailnet: undefined, baseUrl: undefined });
    expect(client.tailnet).toBe('-');
    await client.listDevices();
    expect(path(0)).toBe('/api/v2/tailnet/-/devices');
  });
});

describe('devices with an API access token', () => {
  it('sends Basic auth with the token as user name, and reads the device', async () => {
    const { client, calls, path } = setup([devices([device()])]);
    expect(await client.listDevices()).toEqual([
      {
        id: 'nodeABC123',
        legacyId: '12345',
        name: 'web-01.example-tailnet.ts.net',
        hostname: 'web-01',
        addresses: ['100.64.0.1', 'fd7a:115c:a1e0::1'],
        online: true,
        lastSeen: null,
        os: 'linux',
        user: 'ops@example.com',
        authorized: true,
        tags: ['tag:server'],
        clientVersion: '1.80.0',
        updateAvailable: false,
        created: '2026-01-01T00:00:00Z',
        expires: '2026-07-01T00:00:00Z',
        keyExpiryDisabled: false
      }
    ]);
    expect(calls[0]!.init.headers['authorization']).toBe(`Basic ${btoa(`${TOKEN}:`)}`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.redirect).toBe('error');
    expect(path(0)).toBe('/api/v2/tailnet/example.com/devices');
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ fields: 'default' });
  });
  it('reports lastSeen only while disconnected', async () => {
    const { client } = setup([devices([device({ connectedToControl: false, lastSeen: '2026-08-01T00:00:00Z' }), device({ lastSeen: '2026-08-02T00:00:00Z' })])]);
    const [offline, online] = await client.listDevices();
    expect(offline).toMatchObject({ online: false, lastSeen: '2026-08-01T00:00:00Z' });
    expect(online).toMatchObject({ online: true, lastSeen: null });
  });
  it('falls back to the legacy id, accepts a bare array, and degrades missing fields', async () => {
    const { client } = setup([{ body: [device({ nodeId: undefined, id: 77 }), { id: 'bare' }] }]);
    const [legacy, bare] = await client.listDevices();
    expect(legacy!.id).toBe('77');
    expect(bare).toEqual({
      id: 'bare', legacyId: 'bare', name: null, hostname: null, addresses: [], online: false, lastSeen: null, os: null, user: null,
      authorized: null, tags: [], clientVersion: null, updateAvailable: null, created: null, expires: null, keyExpiryDisabled: null
    });
  });
  it('skips an unreadable row and says so', async () => {
    const skipped: unknown[] = [];
    const { client } = setup([devices([device(), { addresses: 'not-an-array', id: 'x' }, { name: 'no id' }])], { onSkipped: (info) => skipped.push(info) });
    expect((await client.listDevices()).map((d) => d.id)).toEqual(['nodeABC123']);
    expect(skipped).toEqual([{ operation: 'devices.list', index: 1 }, { operation: 'devices.list', index: 2 }]);
  });
  it('never copies key material', async () => {
    const { client } = setup([devices([device()])]);
    expect(JSON.stringify(await client.listDevices())).not.toContain('not-to-be-copied');
  });
  it('does not retry a refused token', async () => {
    const { client, calls } = setup([fail(401, 'token expired')]);
    expect((await caught(client.listDevices())).kind).toBe('unauthorized');
    expect(calls).toHaveLength(1);
  });
  it('rejects an answer that is not a device list', async () => {
    expect((await caught(setup([{ body: { nope: 1 } }]).client.listDevices())).kind).toBe('invalid_response');
    expect((await caught(setup([{ text: '<html>' }]).client.listDevices())).kind).toBe('invalid_response');
  });
});

describe('getDevice', () => {
  it('reads one device by id, and null when unknown', async () => {
    const { client, path } = setup([{ body: device() }, fail(404, 'not found')]);
    expect((await client.getDevice('nodeABC123'))?.hostname).toBe('web-01');
    expect(path(0)).toBe('/api/v2/device/nodeABC123');
    expect(await client.getDevice('a/b')).toBeNull();
    expect(path(1)).toBe('/api/v2/device/a%2Fb');
    expect((await caught(client.getDevice(''))).kind).toBe('invalid_input');
  });
});

describe('devices with an OAuth client', () => {
  it('exchanges the client credentials form-encoded, then sends a bearer token', async () => {
    const { client, calls, path } = setup([granted(), devices([device()])], { auth: { ...oauth.auth, scopes: ['devices:core:read'] } });
    await client.listDevices();
    expect(path(0)).toBe(TAILSCALE_OAUTH_TOKEN_PATH);
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
    expect(Object.keys(calls[0]!.init.headers).some((name) => name.startsWith('x-'))).toBe(false);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init.body))).toEqual({
      grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, scope: 'devices:core:read'
    });
    expect(calls[1]!.init.headers['authorization']).toBe(`Bearer ${ACCESS}`);
  });
  it('reuses the access token until it is about to expire', async () => {
    let at = 0;
    const { client, calls } = setup([granted(ACCESS, 3600), devices([]), devices([]), granted('second-access-token'), devices([])], { ...oauth, now: () => at });
    await client.listDevices();
    at = 3_000_000;
    await client.listDevices();
    at = 3_541_000; // within a minute of expiry
    await client.listDevices();
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(2);
    expect(calls[4]!.init.headers['authorization']).toBe('Bearer second-access-token');
  });
  it('shares one exchange between concurrent calls', async () => {
    const { client, calls } = setup([granted(), devices([]), devices([])], oauth);
    await Promise.all([client.listDevices(), client.listDevices()]);
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
  });
  it('exchanges again, once, when Tailscale refuses the access token', async () => {
    const { client, calls } = setup([granted(), fail(401, 'expired'), granted('second-access-token'), devices([])], oauth);
    await client.listDevices();
    expect(calls[3]!.init.headers['authorization']).toBe('Bearer second-access-token');
  });
  it('gives up after one more exchange', async () => {
    const { client, calls } = setup([granted(), fail(401), granted(), fail(401)], oauth);
    expect((await caught(client.listDevices())).kind).toBe('unauthorized');
    expect(calls).toHaveLength(4);
  });
  it('does not exchange again on 403, which a new token would not fix', async () => {
    const { client, calls } = setup([granted(), fail(403, 'missing scope')], oauth);
    expect((await caught(client.listDevices())).kind).toBe('forbidden');
    expect(calls).toHaveLength(2);
  });
  it('reports a refused client and an unusable token answer', async () => {
    expect((await caught(setup([fail(401, `bad client ${CLIENT_SECRET}`)], oauth).client.listDevices())).message).toContain('[redacted]');
    expect((await caught(setup([{ body: { token_type: 'Bearer' } }], oauth).client.listDevices())).kind).toBe('invalid_response');
  });
  it('keeps the client secret in one body and every credential out of URLs', async () => {
    const { client, calls } = setup([granted(), devices([device()]), devices([device()])], oauth);
    await client.listDevices();
    await client.probe();
    expect(calls.filter((c) => (c.init.body ?? '').includes(CLIENT_SECRET))).toHaveLength(1);
    for (const call of calls) for (const secret of SECRETS) expect(call.url.href).not.toContain(secret);
    expect(calls.filter((c) => c.init.method !== 'GET').map((c) => c.url.pathname)).toEqual([TAILSCALE_OAUTH_TOKEN_PATH]);
  });
});

describe('probe', () => {
  it('counts devices, reports a refused credential, and rejects anything else', async () => {
    expect(await setup([devices([device(), device()])]).client.probe()).toEqual({ authenticated: true, deviceCount: 2 });
    for (const status of [401, 403]) {
      expect(await setup([fail(status)]).client.probe()).toEqual({ authenticated: false, deviceCount: null });
    }
    expect((await caught(setup([fail(503, 'down')]).client.probe())).kind).toBe('unavailable');
  });
});

describe('errors', () => {
  it.each([[400, 'invalid_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [429, 'rate_limited'], [500, 'unavailable']])('maps %i to %s', async (status, kind) => {
    const error = await caught(setup([fail(status as number)]).client.listDevices());
    expect(error).toMatchObject({ kind, status, operation: 'devices.list' });
  });
  it('carries the provider message, without an echoed credential', async () => {
    const error = await caught(setup([fail(401, `invalid token ${TOKEN}`)]).client.listDevices());
    expect(error.message).toBe('Tailscale refused devices.list (HTTP 401): invalid token [redacted]');
  });
  it('reports the retry delay of a 429', async () => {
    const error = await caught(setup([{ status: 429, body: { message: 'slow' }, headers: { 'retry-after': '7' } }]).client.listDevices());
    expect(error).toMatchObject({ kind: 'rate_limited', retryAfterMs: 7000, retryable: true });
  });
  it('refuses locally once the rate budget is spent', async () => {
    const { client } = setup([devices([]), devices([])], { rateBudget: createRateBudget({ capacity: 1, refillPerSecond: 0.001, maxWaitMs: 5 }) });
    await client.listDevices();
    expect(await caught(client.listDevices())).toMatchObject({ kind: 'rate_limited', detail: { source: 'local_rate_budget' } });
  });
  it('fails on an oversized success, and keeps the status of an oversized refusal', async () => {
    const big = (status: number) => () => new Response('{}', { status, headers: { 'content-length': String(64 * 1024 * 1024) } });
    expect(await caught(setup([big(200)]).client.listDevices())).toMatchObject({ kind: 'invalid_response', message: expect.stringMatching(/too large/) });
    expect((await caught(setup([big(401)]).client.listDevices())).kind).toBe('unauthorized');
  });
  it('reports a body that times out as a timeout, and honours an abort', async () => {
    const stalled = () => new Response(new ReadableStream({ pull: (c) => c.error(new DOMException('timed out', 'TimeoutError')) }));
    expect((await caught(setup([stalled]).client.listDevices())).kind).toBe('timeout');
    const controller = new AbortController();
    controller.abort();
    expect((await caught(setup([devices([])]).client.listDevices({ signal: controller.signal }))).kind).toBe('aborted');
  });
  it('never reports a network error message, which could hold a URL', async () => {
    const { client } = setup([() => { throw Object.assign(new Error(`connect failed ${BASE}/?${TOKEN}`), { code: 'ECONNREFUSED' }); }]);
    const error = await caught(client.listDevices());
    expect(error).toMatchObject({ kind: 'unavailable', detail: { networkCode: 'ECONNREFUSED' } });
    expect(JSON.stringify(error)).not.toContain('example.invalid');
  });
});

describe('surface', () => {
  it('has only reads', () => {
    expect(Object.keys(setup([]).client).sort()).toEqual(['getDevice', 'listDevices', 'probe', 'tailnet']);
  });
});
