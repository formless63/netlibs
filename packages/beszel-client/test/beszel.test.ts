import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import * as beszel from '../src/index.ts';
import { BESZEL_PATHS, BeszelError, createBeszelClient, readPocketBaseError, tokenExpiry } from '../src/index.ts';

const EMAIL = 'reader@example.com';
const PASSWORD = 'synthetic-password-0001';
const TOKEN = 'synthetic-session-0001';
const BASE = 'https://hub.example.invalid';
type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
const login = (token = TOKEN): Reply => ({ body: { token, record: { id: 'u1', email: EMAIL } } });
const page = (items: unknown[], over: Record<string, unknown> = {}): Reply => ({
  body: { page: 1, perPage: 200, totalItems: items.length, totalPages: 1, items, ...over }
});
const fail = (status: number, message: string, data: Record<string, unknown> = {}): Reply => ({ status, body: { status, message, data } });
const system = (over: Record<string, unknown> = {}) => ({
  id: 'sys1',
  name: 'web-01',
  host: '192.0.2.11',
  port: '45876',
  status: 'up',
  users: ['u1'],
  updated: '2026-08-13 07:00:00.000Z',
  ...over
});
/** A JWT-shaped token (unsigned) that expires at `exp` seconds. */
const jwt = (exp: number, id = 'x') => `${btoa('{"alg":"none"}')}.${btoa(JSON.stringify({ exp, id })).replace(/=+$/, '')}.sig`;

function setup(replies: Reply[], extra: Partial<beszel.BeszelOptions> = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, ...(reply.headers ? { headers: reply.headers } : {}) });
  };
  const client = createBeszelClient({
    baseUrl: BASE,
    email: EMAIL,
    password: PASSWORD,
    fetch,
    rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }),
    ...extra
  });
  return { client, calls, path: (i: number) => calls[i]!.url.pathname, query: (i: number) => Object.fromEntries(calls[i]!.url.searchParams) };
}

async function caught(promise: Promise<unknown>, secrets: string[] = []): Promise<BeszelError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(BeszelError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of [PASSWORD, TOKEN, EMAIL, ...secrets]) expect(text).not.toContain(secret);
  return error as BeszelError;
}

describe('configuration', () => {
  it('requires https unless allowed, and both credentials', () => {
    expect(() => createBeszelClient({ baseUrl: 'http://hub.lan:8090', email: EMAIL, password: PASSWORD })).toThrow(/must use https/);
    expect(() => createBeszelClient({ baseUrl: 'http://localhost:8090', email: EMAIL, password: PASSWORD, allowLoopbackHttp: true })).not.toThrow();
    expect(() => createBeszelClient({ baseUrl: BASE, email: EMAIL, password: '' })).toThrow(BeszelError);
    expect(() => createBeszelClient({ baseUrl: BASE, email: ' ', password: PASSWORD })).toThrow(BeszelError);
    for (const url of ['nope', 'https://u:p@a.example', 'https://a.example?x=1']) {
      expect(() => createBeszelClient({ baseUrl: url, email: EMAIL, password: PASSWORD })).toThrow(BeszelError);
    }
  });
});

describe('health', () => {
  it('reads PocketBase health without a credential', async () => {
    const { client, calls, path } = setup([{ body: { code: 200, message: 'API is healthy.', data: {} } }]);
    expect(await client.health()).toEqual({ httpStatus: 200, message: 'API is healthy.' });
    expect(path(0)).toBe(BESZEL_PATHS.health);
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
  });
  it('rejects a refusal and a body that is not PocketBase', async () => {
    expect((await caught(setup([fail(502, 'Bad Gateway')]).client.health())).kind).toBe('unavailable');
    expect(await caught(setup([{ text: '<html>nginx</html>' }]).client.health())).toMatchObject({ kind: 'invalid_response', detail: { notEnvelope: true } });
  });
  it('records an envelope status that disagrees with HTTP', async () => {
    expect(await caught(setup([{ status: 502, body: { status: 404, message: 'Missing.' } }]).client.health())).toMatchObject({
      kind: 'unavailable',
      detail: { envelopeStatus: 404 }
    });
  });
});

describe('listSystems', () => {
  it('logs in as an ordinary user, then reads with the bare token', async () => {
    const { client, calls, path, query } = setup([login(), page([system()])]);
    expect(await client.listSystems()).toEqual([
      { id: 'sys1', name: 'web-01', host: '192.0.2.11', port: 45_876, status: 'up', updated: '2026-08-13 07:00:00.000Z', sharedWithCount: 1 }
    ]);
    expect([path(0), calls[0]!.init.method]).toEqual(['/api/collections/users/auth-with-password', 'POST']);
    expect(JSON.parse(calls[0]!.init.body!)).toEqual({ identity: EMAIL, password: PASSWORD });
    expect([path(1), calls[1]!.init.method, calls[1]!.init.headers['authorization']]).toEqual([BESZEL_PATHS.systems, 'GET', TOKEN]);
    expect(query(1)).toEqual({ page: '1', perPage: '200' });
    for (const call of calls) expect(call.url.toString()).not.toMatch(/_superusers|synthetic|reader/);
  });
  it('passes a filter through', async () => {
    const { client, query } = setup([login(), page([])]);
    expect(await client.listSystems({ filter: 'status = "up"' })).toEqual([]);
    expect(query(1)['filter']).toBe('status = "up"');
  });
  it('follows totalPages, and reads a full page again when the total is missing', async () => {
    const { client, query } = setup([login(), page([system({ id: 'a' })], { totalPages: 2 }), page([system({ id: 'b' })], { page: 2, totalPages: 2 })]);
    expect((await client.listSystems()).map((s) => s.id)).toEqual(['a', 'b']);
    expect(query(2)['page']).toBe('2');
    const full = Array.from({ length: 200 }, (_, i) => system({ id: `s${i}` }));
    const untotalled = setup([login(), { body: { items: full } }, { body: { items: [system({ id: 'last' }), system({ id: 's0' })] } }]);
    const all = await untotalled.client.listSystems();
    expect(all).toHaveLength(201);
    expect(all.at(-1)!.id).toBe('last');
  });
  it('fails rather than truncate a list that does not end', async () => {
    const full = Array.from({ length: 200 }, (_, i) => system({ id: `s${i}` }));
    const replies = [login(), ...Array.from({ length: 25 }, (_, p) => page(full.map((s) => ({ ...s, id: `${p}-${s.id}` })), { totalPages: 99 }))];
    expect((await caught(setup(replies).client.listSystems())).message).toMatch(/did not end within 25 pages/);
  });
  it('degrades missing fields, keeps unknown statuses, and skips unreadable rows', async () => {
    const skipped: unknown[] = [];
    const { client } = setup([login(), page([{ id: 'bare' }, { noId: true }, system({ id: 'p', port: 45876, status: 'future' }), system({ id: 'q', port: '99999' })])], {
      onSkipped: (info) => skipped.push(info)
    });
    expect(await client.listSystems()).toEqual([
      { id: 'bare', name: null, host: null, port: null, status: '', updated: null, sharedWithCount: 0 },
      { ...{ id: 'p', name: 'web-01', host: '192.0.2.11', port: 45_876, status: 'future', updated: '2026-08-13 07:00:00.000Z', sharedWithCount: 1 } },
      { id: 'q', name: 'web-01', host: '192.0.2.11', port: null, status: 'up', updated: '2026-08-13 07:00:00.000Z', sharedWithCount: 1 }
    ]);
    expect(skipped).toEqual([{ operation: 'systems.list', index: 1 }]);
  });
  it('rejects a body that is not a list envelope', async () => {
    expect((await caught(setup([login(), { body: { unexpected: true } }]).client.listSystems())).kind).toBe('invalid_response');
  });
});

describe('the session', () => {
  it('reuses a token across reads', async () => {
    const { client, calls } = setup([login(), page([]), page([])]);
    await client.listSystems();
    await client.listSystems();
    expect(calls.filter((call) => call.init.method === 'POST')).toHaveLength(1);
  });
  it('logs in again before the token expires, because PocketBase reads an expired token as a guest', async () => {
    let now = 1_000_000_000_000;
    const first = jwt(now / 1000 + 3600, 'a');
    const second = jwt(now / 1000 + 7200, 'b');
    const { client, calls } = setup([login(first), page([]), page([]), login(second), page([])], { now: () => now });
    await client.listSystems();
    now += 30 * 60_000;
    await client.listSystems();
    now += 29.5 * 60_000; // within a minute of expiry
    await client.listSystems();
    expect(calls.map((call) => call.init.method)).toEqual(['POST', 'GET', 'GET', 'POST', 'GET']);
    expect(calls[4]!.init.headers['authorization']).toBe(second);
    expect(tokenExpiry(first)).toBe(now - 59.5 * 60_000 + 3_600_000);
    expect(tokenExpiry('opaque')).toBeNull();
  });
  it('keeps an opaque token for five minutes', async () => {
    let now = 0;
    const { client, calls } = setup([login(), page([]), page([]), login(), page([])], { now: () => now });
    await client.listSystems();
    now = 4 * 60_000;
    await client.listSystems();
    now = 6 * 60_000;
    await client.listSystems();
    expect(calls.filter((call) => call.init.method === 'POST')).toHaveLength(2);
  });
  it('logs in once more after a 401, then gives up', async () => {
    const retried = setup([login('old-token'), fail(401, 'The request requires valid record authorization token.'), login('new-token'), page([system()])]);
    expect(await retried.client.listSystems()).toHaveLength(1);
    expect(retried.calls[3]!.init.headers['authorization']).toBe('new-token');
    const dead = setup([login(), fail(401, 'no'), login(), fail(401, 'no')]);
    expect((await caught(dead.client.listSystems())).kind).toBe('unauthorized');
    expect(dead.calls).toHaveLength(4);
  });
  it('reports a wrong password as unauthorized, without copying data, email or password', async () => {
    const { client, calls } = setup([fail(400, `Failed to authenticate. ${PASSWORD}`, { identity: { code: 'validation_invalid_email', message: EMAIL } })]);
    const error = await caught(client.listSystems());
    expect(error).toMatchObject({ kind: 'unauthorized', status: 400, operation: 'auth.login' });
    expect(error.message).toContain('Failed to authenticate. [redacted]');
    expect(JSON.stringify(error)).not.toContain('validation_invalid_email');
    expect(calls).toHaveLength(1);
  });
  it('keeps the token out of a later failure', async () => {
    const error = await caught(setup([login(), fail(500, `boom ${TOKEN}`)]).client.listSystems());
    expect(error.kind).toBe('unavailable');
  });
  it('rejects a login answer without a token', async () => {
    expect((await caught(setup([{ body: { record: {} } }]).client.listSystems())).kind).toBe('invalid_response');
  });
});

describe('errors', () => {
  it.each([[400, 'invalid_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [429, 'rate_limited'], [500, 'unavailable']])('maps %i to %s', async (status, kind) => {
    expect((await caught(setup([fail(status, 'nope')]).client.health())).kind).toBe(kind as never);
  });
  it('reads both PocketBase envelope spellings', () => {
    expect(readPocketBaseError({ status: 400, message: 'm', data: { identity: 'x' } })).toEqual({ status: 400, message: 'm' });
    expect(readPocketBaseError({ code: 404, message: 'm' })).toEqual({ status: 404, message: 'm' });
    expect(readPocketBaseError('<html>')).toEqual({ status: null, message: null });
  });
  it('keeps the status of an oversized refusal and fails an oversized success', async () => {
    const big = { text: '{}', headers: { 'content-length': String(64 * 1024 * 1024) } };
    expect((await caught(setup([{ ...big, status: 401 }]).client.listSystems())).kind).toBe('unauthorized');
    expect((await caught(setup([{ ...big, status: 200 }]).client.listSystems())).message).toMatch(/too large/);
  });
  it('reports the local rate budget before any request', async () => {
    const { client, calls } = setup([login(), page([])], { rateBudget: createRateBudget({ capacity: 1, refillPerSecond: 0.001, maxWaitMs: 5 }) });
    expect(await caught(client.listSystems())).toMatchObject({ kind: 'rate_limited', detail: { source: 'local_rate_budget' } });
    expect(calls).toHaveLength(1);
  });
});

describe('read-only surface', () => {
  it('exposes reads only; the login is the one POST', () => {
    const { client } = setup([]);
    expect(Object.keys(client).sort()).toEqual(['health', 'listSystems']);
    expect(Object.keys(beszel).filter((name) => /^(update|delete|remove|patch|set|write)/i.test(name))).toEqual([]);
  });
});
