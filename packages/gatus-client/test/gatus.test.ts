import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import * as gatus from '../src/index.ts';
import { createGatusClient, GatusError, gatusEndpointKey, readGatusErrorText } from '../src/index.ts';

const USERNAME = 'synthetic-user-0001';
const PASSWORD = 'synthetic-password-0001';
const BASIC = btoa(`${USERNAME}:${PASSWORD}`);
const BASE = 'https://status.example.invalid';
type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
const probe = (oidc: boolean, authenticated = !oidc): Reply => ({ body: { oidc, authenticated } });
const result = (over: Record<string, unknown> = {}) => ({ status: 200, success: true, timestamp: '2026-08-13T07:00:00Z', duration: 12_000_000, ...over });
const status = (over: Record<string, unknown> = {}) => ({ key: 'core_web', name: 'Web', group: 'core', results: [result()], ...over });

function setup(replies: Reply[], extra: Partial<gatus.GatusOptions> = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, ...(reply.headers ? { headers: reply.headers } : {}) });
  };
  const client = createGatusClient({ baseUrl: BASE, fetch, rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }), ...extra });
  return { client, calls, path: (i: number) => calls[i]!.url.pathname };
}
const withAuth = { username: USERNAME, password: PASSWORD };

async function caught(promise: Promise<unknown>): Promise<GatusError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(GatusError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of [PASSWORD, BASIC]) expect(text).not.toContain(secret);
  return error as GatusError;
}

describe('configuration', () => {
  it('requires https unless http is allowed for the host', () => {
    expect(() => createGatusClient({ baseUrl: 'http://status.lan' })).toThrow(/must use https/);
    expect(() => createGatusClient({ baseUrl: 'http://status.lan', allowHttpHost: (host) => host === 'status.lan' })).not.toThrow();
    for (const url of ['nope', 'https://u:p@a.example', 'https://a.example?x=1', 'https://a.example#f', 'ftp://a.example']) {
      expect(() => createGatusClient({ baseUrl: url })).toThrow(GatusError);
    }
  });
  it('needs both halves of Basic auth, or neither', () => {
    expect(() => createGatusClient({ baseUrl: BASE })).not.toThrow();
    expect(() => createGatusClient({ baseUrl: BASE, username: USERNAME })).toThrow(/both/);
    expect(() => createGatusClient({ baseUrl: BASE, username: USERNAME, password: '' })).toThrow(/both/);
    expect(() => createGatusClient({ baseUrl: BASE, username: 'a:b', password: 'p' })).toThrow(/malformed/);
  });
});

describe('probeConfig', () => {
  it.each([
    [false, true, 'direct'],
    [false, false, 'direct'],
    [true, false, 'oidc']
  ] as const)('oidc %p, authenticated %p is %s mode, with no credential sent', async (oidc, authenticated, mode) => {
    const { client, calls, path } = setup([probe(oidc, authenticated)], withAuth);
    expect(await client.probeConfig()).toEqual({ oidc, authenticated, mode });
    expect(path(0)).toBe('/api/v1/config');
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
  });
  it('is never cached', async () => {
    const { client, calls } = setup([probe(false), probe(true)]);
    expect((await client.probeConfig()).mode).toBe('direct');
    expect((await client.probeConfig()).mode).toBe('oidc');
    expect(calls).toHaveLength(2);
  });
  it('rejects another shape', async () => {
    expect((await caught(setup([{ body: { oidc: 'yes' } }]).client.probeConfig())).kind).toBe('invalid_response');
  });
});

describe('health', () => {
  it('reads UP without a credential', async () => {
    const { client, calls, path } = setup([{ body: { status: 'UP' } }], withAuth);
    expect(await client.health()).toEqual({ status: 'UP', httpStatus: 200 });
    expect(path(0)).toBe('/health');
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
  });
  it('resolves DOWN, which Gatus sends with HTTP 500', async () => {
    expect(await setup([{ status: 500, body: { status: 'DOWN', reason: 'db' } }]).client.health()).toEqual({ status: 'DOWN', httpStatus: 500 });
  });
  it('rejects a body that is not Gatus', async () => {
    expect((await caught(setup([{ status: 502, text: '<html>bad gateway</html>' }]).client.health())).kind).toBe('unavailable');
    expect((await caught(setup([{ text: '<html>' }]).client.health())).kind).toBe('invalid_response');
    expect((await caught(setup([{ text: '' }]).client.health())).kind).toBe('invalid_response');
  });
  it('never reads an oversized answer as a health fact', async () => {
    const big = { text: '{}', headers: { 'content-length': String(64 * 1024 * 1024) } };
    expect((await caught(setup([{ ...big, status: 200 }]).client.health())).kind).toBe('invalid_response');
    expect((await caught(setup([{ ...big, status: 500 }]).client.health())).kind).toBe('unavailable');
  });
});

describe('listEndpointStatuses', () => {
  it('probes, then reads with Basic auth', async () => {
    const { client, calls, path } = setup([probe(false, false), { body: [status()] }], withAuth);
    expect(await client.listEndpointStatuses()).toEqual([
      { key: 'core_web', name: 'Web', group: 'core', success: true, httpStatus: 200, observedAt: '2026-08-13T07:00:00Z', errorCount: 0 }
    ]);
    expect([path(0), path(1)]).toEqual(['/api/v1/config', '/api/v1/endpoints/statuses']);
    expect(calls[1]!.init.headers['authorization']).toBe(`Basic ${BASIC}`);
    expect(calls.every((call) => call.init.method === 'GET' && call.init.redirect === 'error')).toBe(true);
  });
  it('sends no credential to an open Gatus, and passes paging through', async () => {
    const { client, calls } = setup([probe(false), { body: [] }]);
    await client.listEndpointStatuses({ page: 2, pageSize: 25 });
    expect(calls[1]!.init.headers['authorization']).toBeUndefined();
    expect(Object.fromEntries(calls[1]!.url.searchParams)).toEqual({ page: '2', pageSize: '25' });
  });
  it('refuses in OIDC mode without trying', async () => {
    const { client, calls } = setup([probe(true)]);
    const error = await caught(client.listEndpointStatuses());
    expect(error).toMatchObject({ kind: 'forbidden', code: 'oidc_required' });
    expect(calls).toHaveLength(1);
  });
  it('takes the newest result, counts errors, and degrades missing fields', async () => {
    const { client } = setup([
      probe(false),
      { body: [status({ results: [result({ success: false }), result({ success: false, errors: ['refused', 'timeout'], timestamp: 'later' })] }), { key: 'bare' }] }
    ]);
    expect(await client.listEndpointStatuses()).toEqual([
      { key: 'core_web', name: 'Web', group: 'core', success: false, httpStatus: 200, observedAt: 'later', errorCount: 2 },
      { key: 'bare', name: null, group: null, success: null, httpStatus: null, observedAt: null, errorCount: 0 }
    ]);
  });
  it('skips an unreadable row and says so', async () => {
    const skipped: unknown[] = [];
    const { client } = setup([probe(false), { body: [status({ key: 'good' }), { noKey: true }] }], { onSkipped: (info) => skipped.push(info) });
    expect((await client.listEndpointStatuses()).map((s) => s.key)).toEqual(['good']);
    expect(skipped).toEqual([{ operation: 'endpoints.statuses', index: 1 }]);
  });
  it('rejects a body that is not a list', async () => {
    expect((await caught(setup([probe(false), { body: { x: 1 } }]).client.listEndpointStatuses())).kind).toBe('invalid_response');
  });
  it('keeps credentials out of a refusal', async () => {
    const error = await caught(setup([probe(false, false), { status: 401, text: `Unauthorized ${PASSWORD}` }], withAuth).client.listEndpointStatuses());
    expect(error).toMatchObject({ kind: 'unauthorized', status: 401, operation: 'endpoints.statuses' });
    expect(error.message).toContain('Unauthorized [redacted]');
  });
});

describe('per-endpoint reads', () => {
  it('reads an uptime fraction without a credential', async () => {
    const { client, calls, path } = setup([{ text: '0.987600' }], withAuth);
    expect(await client.endpointUptime('core_web', '24h')).toEqual({ key: 'core_web', duration: '24h', uptime: 0.9876 });
    expect(path(0)).toBe('/api/v1/endpoints/core_web/uptimes/24h');
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
  });
  it('reads whole milliseconds, and encodes the key', async () => {
    const { client, calls } = setup([{ text: '142' }]);
    expect(await client.endpointResponseTime('a/b c', '1h')).toEqual({ key: 'a/b c', duration: '1h', averageMs: 142 });
    expect(calls[0]!.url.pathname).toBe('/api/v1/endpoints/a%2Fb%20c/response-times/1h');
  });
  it('checks input before any request', async () => {
    const { client, calls } = setup([]);
    expect((await caught(client.endpointUptime('k', '3d' as never))).kind).toBe('invalid_input');
    expect((await caught(client.endpointUptime('', '1h'))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
  it('maps an unknown key to not_found and rejects a body that is not a number', async () => {
    expect((await caught(setup([{ status: 404, text: 'endpoint not found' }]).client.endpointUptime('x', '24h'))).kind).toBe('not_found');
    for (const text of ['not-a-number', '0.5abc', '2.0', '']) {
      expect((await caught(setup([{ text }]).client.endpointUptime('x', '24h'))).kind).toBe('invalid_response');
    }
    expect((await caught(setup([{ text: '12.5' }]).client.endpointResponseTime('x', '24h'))).kind).toBe('invalid_response');
  });
});

describe('errors', () => {
  it.each([[400, 'invalid_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [429, 'rate_limited'], [500, 'unavailable'], [503, 'unavailable']])('maps %i to %s', async (code, kind) => {
    expect((await caught(setup([{ status: code, text: 'nope' }]).client.probeConfig())).kind).toBe(kind as never);
  });
  it('reads the JSON error shape and plain text', async () => {
    expect((await caught(setup([{ status: 500, body: { error: 'marshal failed' } }]).client.probeConfig())).message).toContain(': marshal failed');
    expect(readGatusErrorText('  Unauthorized ')).toBe('Unauthorized');
    expect(readGatusErrorText('')).toBeNull();
  });
  it('keeps the status of an oversized refusal and fails an oversized success', async () => {
    const big = { text: '{}', headers: { 'content-length': String(64 * 1024 * 1024) } };
    expect((await caught(setup([{ ...big, status: 401 }]).client.probeConfig())).kind).toBe('unauthorized');
    expect((await caught(setup([{ ...big, status: 200 }]).client.probeConfig())).message).toMatch(/too large/);
  });
  it('reports the local rate budget', async () => {
    const { client } = setup([probe(false), probe(false)], { rateBudget: createRateBudget({ capacity: 1, refillPerSecond: 0.001, maxWaitMs: 5 }) });
    await client.probeConfig();
    expect(await caught(client.probeConfig())).toMatchObject({ kind: 'rate_limited', detail: { source: 'local_rate_budget' } });
  });
  it('honours an AbortSignal', async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await caught(setup([probe(false)]).client.probeConfig({ signal: controller.signal }))).kind).toBe('aborted');
  });
});

describe('read-only surface', () => {
  it('has only reads, and every request is a GET', async () => {
    const { client, calls } = setup([{ body: { status: 'UP' } }, probe(false), { body: [] }, { text: '1' }, { text: '1' }], withAuth);
    expect(Object.keys(client).sort()).toEqual(['endpointResponseTime', 'endpointUptime', 'health', 'listEndpointStatuses', 'probeConfig']);
    await client.health();
    await client.listEndpointStatuses();
    await client.endpointUptime('k', '7d');
    await client.endpointResponseTime('k', '30d');
    expect(calls.map((call) => call.init.method)).toEqual(['GET', 'GET', 'GET', 'GET', 'GET']);
    expect(calls.filter((call) => 'authorization' in call.init.headers).map((call) => call.url.pathname)).toEqual(['/api/v1/endpoints/statuses']);
    for (const call of calls) expect(call.url.toString()).not.toContain(PASSWORD);
    expect(Object.keys(gatus).filter((name) => /^(update|delete|remove|patch|set|write|push)/i.test(name))).toEqual([]);
  });
});

describe('gatusEndpointKey', () => {
  it("matches Gatus's key rule, lower case included", () => {
    expect(gatusEndpointKey('core', 'web')).toBe('core_web');
    expect(gatusEndpointKey(' My Group ', 'Front.End/API #1 + 2 & co_x,y')).toBe('my-group_front-end-api--1---2---co-x-y');
    expect(gatusEndpointKey('', 'Web')).toBe('_web');
  });
});
