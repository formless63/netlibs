import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { cookieHeader, createTermixClient, readStatusEntry, TermixError, type TermixOptions } from '../src/index.ts';

const PASSWORD = 'synthetic-password-value-0001';
const TOKEN = 'synthetic-jwt-value-0002';
const COOKIE = 'synthetic-cookie-value-0003';
const BASE = 'https://termix.example.invalid';
const SECRETS = [PASSWORD, TOKEN, COOKIE];

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | (() => Response);
const loggedIn = (token = TOKEN): Reply => ({ body: { token } });
const cookieOnly = (): Reply => ({ body: {}, headers: { 'set-cookie': `jwt=${COOKIE}; Path=/; HttpOnly; Expires=Wed, 21 Oct 2026 07:28:00 GMT` } });
const fail = (status: number, message = 'nope'): Reply => ({ status, body: { message } });
const host = (extra: Record<string, unknown> = {}) => ({ id: 1, name: 'web-01', ip: '192.0.2.11', username: 'admin', password: 'stored-host-secret', ...extra });
const session = (extra: Record<string, unknown> = {}) => ({
  sessionId: 'sess-1', hostId: 1, hostName: 'web-01', tabInstanceId: 'tab-1', isConnected: true, createdAt: 1_755_000_000_000,
  isOwnSession: true, sharedByUsername: null, permissionLevel: null, shareId: null, ...extra
});

type Extra = { [K in keyof TermixOptions]?: TermixOptions[K] | undefined };
function setup(replies: Reply[], extra: Extra = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (typeof reply === 'function') return reply();
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  };
  const client = createTermixClient({
    baseUrl: BASE,
    username: 'reader',
    password: PASSWORD,
    fetch,
    rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }),
    ...(extra as Partial<TermixOptions>)
  });
  return { client, calls, path: (i: number) => calls[i]!.url.pathname };
}

async function caught(promise: Promise<unknown>): Promise<TermixError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(TermixError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return error as TermixError;
}

describe('configuration', () => {
  it('requires https unless http is allowed for the host, and a full login', () => {
    const at = (baseUrl: string, extra: Partial<TermixOptions> = {}) => () => createTermixClient({ baseUrl, username: 'u', password: 'p', ...extra });
    expect(at('http://termix.lan:8080')).toThrow(/must use https/);
    expect(at('http://localhost:8080', { allowLoopbackHttp: true })).not.toThrow();
    expect(at('http://termix.lan:8080', { allowHttpHost: (h) => h === 'termix.lan' })).not.toThrow();
    for (const url of ['https://u:p@a.example', 'https://a.example?x=1', 'https://a.example#f', 'ftp://a.example', 'nope']) expect(at(url)).toThrow(TermixError);
    expect(at(BASE, { password: '' })).toThrow(/username and a password/);
    expect(at(BASE, { username: ' ' })).toThrow(/username and a password/);
  });
});

describe('login', () => {
  it('uses the token in the login answer', async () => {
    const { client, calls, path } = setup([loggedIn(), { body: [] }, { body: {} }]);
    await client.listHosts();
    expect([path(0), calls[0]!.init.method, JSON.parse(calls[0]!.init.body!)]).toEqual(['/users/login', 'POST', { username: 'reader', password: PASSWORD }]);
    expect(calls.map((c) => c.url.pathname)).toEqual(['/users/login', '/host/db/host', '/status']);
    for (const call of calls.slice(1)) expect(call.init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
  });
  it('falls back to /users/me/token with the session cookie', async () => {
    const { client, calls, path } = setup([cookieOnly(), { body: { token: TOKEN } }, { body: [] }, { body: {} }]);
    await client.listHosts();
    expect(path(1)).toBe('/users/me/token');
    expect(calls[1]!.init.headers['cookie']).toBe(`jwt=${COOKIE}`);
    expect(calls[2]!.init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
  });
  it('fails clearly when no token comes back', async () => {
    expect(await caught(setup([{ body: {} }]).client.listSessions())).toMatchObject({ kind: 'invalid_response', code: 'no_token' });
    expect(await caught(setup([cookieOnly(), { body: { nope: 1 } }]).client.listSessions())).toMatchObject({ code: 'no_token' });
  });
  it('logs in once, shares a login between concurrent calls, and keeps credentials out of URLs', async () => {
    const { client, calls } = setup([loggedIn(), { body: [] }, { body: [] }, { body: [] }]);
    await Promise.all([client.listSessions(), client.listSessions()]);
    await client.listSessions();
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
    expect(calls.filter((c) => (c.init.body ?? '').includes(PASSWORD))).toHaveLength(1);
    for (const call of calls) for (const secret of SECRETS) expect(call.url.href).not.toContain(secret);
  });
  it('logs in again once when Termix refuses the token', async () => {
    const { client, calls } = setup([loggedIn('first-token'), fail(401, 'Session expired'), loggedIn('second-token'), { body: [] }]);
    await client.listSessions();
    expect(calls[3]!.init.headers['authorization']).toBe('Bearer second-token');
  });
  it('gives up after one more login, and does not log in again for a fresh 403', async () => {
    const twice = setup([loggedIn(), fail(401), loggedIn(), fail(401)]);
    expect((await caught(twice.client.listSessions())).kind).toBe('unauthorized');
    expect(twice.calls).toHaveLength(4);
    const forbidden = setup([loggedIn(), fail(403)]);
    expect((await caught(forbidden.client.listSessions())).kind).toBe('forbidden');
    expect(forbidden.calls).toHaveLength(2);
  });
  it('marks a refused password login as disabled', async () => {
    expect(await caught(setup([fail(403, 'Password authentication is currently disabled.')]).client.listHosts())).toMatchObject({ kind: 'forbidden', code: 'password_login_disabled' });
  });
  it('charges a login more than a read', async () => {
    const budget = createRateBudget({ capacity: 2, refillPerSecond: 0.001, maxWaitMs: 5 });
    expect(await caught(setup([loggedIn()], { rateBudget: budget }).client.probe())).toMatchObject({ kind: 'rate_limited', detail: { source: 'local_rate_budget' } });
  });
});

describe('hosts', () => {
  it('merges each host with its status entry, and copies nothing else', async () => {
    const { client } = setup([loggedIn(), { body: [host(), host({ id: 2, name: 'db-01' }), host({ id: 3 })] }, { body: { 1: { connected: true, lastChecked: '2026-08-01T00:00:00Z' }, 2: { status: 'offline', lastChecked: '2026-08-02T00:00:00Z' } } }]);
    const hosts = await client.listHosts();
    expect(hosts).toEqual([
      { id: '1', name: 'web-01', ip: '192.0.2.11', online: true, lastSeenAt: null },
      { id: '2', name: 'db-01', ip: '192.0.2.11', online: false, lastSeenAt: '2026-08-02T00:00:00Z' },
      { id: '3', name: 'web-01', ip: '192.0.2.11', online: null, lastSeenAt: null }
    ]);
    expect(JSON.stringify(hosts)).not.toContain('stored-host-secret');
  });
  it('reads every documented-looking status form', () => {
    expect(readStatusEntry(true)).toEqual({ online: true, lastSeenAt: null });
    expect(readStatusEntry({ isConnected: false, lastSeen: 'x' })).toEqual({ online: false, lastSeenAt: 'x' });
    expect(readStatusEntry({ status: 'Online' }).online).toBe(true);
    expect(readStatusEntry({ status: 'weird' }).online).toBeNull();
    expect(readStatusEntry('online')).toEqual({ online: null, lastSeenAt: null });
  });
  it('ignores inherited keys, degrades a bare record, and skips one without an id', async () => {
    const skipped: unknown[] = [];
    const { client } = setup([loggedIn(), { body: { hosts: [{ id: 'constructor' }, { name: 'no id' }] } }, { body: [] }], { onSkipped: (info) => skipped.push(info) });
    expect(await client.listHosts()).toEqual([{ id: 'constructor', name: null, ip: null, online: null, lastSeenAt: null }]);
    expect(skipped).toEqual([{ operation: 'hosts.list', index: 1 }]);
  });
  it('rejects a host list in an unknown shape', async () => {
    expect((await caught(setup([loggedIn(), { body: { nope: [] } }, { body: {} }]).client.listHosts())).kind).toBe('invalid_response');
  });
});

describe('sessions', () => {
  it('reads sessions, dropping internal ids', async () => {
    const { client, path } = setup([loggedIn(), { body: [session(), session({ sessionId: 's2', isOwnSession: false, sharedByUsername: 'alice', permissionLevel: 'view' }), { hostId: 1 }] }]);
    expect(await client.listSessions()).toEqual([
      { sessionId: 'sess-1', hostId: '1', hostName: 'web-01', isConnected: true, createdAt: 1_755_000_000_000, isOwnSession: true, sharedByUsername: null, permissionLevel: null },
      { sessionId: 's2', hostId: '1', hostName: 'web-01', isConnected: true, createdAt: 1_755_000_000_000, isOwnSession: false, sharedByUsername: 'alice', permissionLevel: 'view' }
    ]);
    expect(path(1)).toBe('/open-tabs/active-sessions');
  });
});

describe('probe', () => {
  it('reads /users/me, and reports how a credential was refused', async () => {
    const { client, path } = setup([loggedIn(), { body: { username: 'reader' } }]);
    expect(await client.probe()).toEqual({ authenticated: true, rejectedStatus: null });
    expect(path(1)).toBe('/users/me');
    for (const status of [401, 403]) {
      expect(await setup([fail(status)]).client.probe()).toEqual({ authenticated: false, rejectedStatus: status });
    }
    expect((await caught(setup([fail(503, 'down')]).client.probe())).kind).toBe('unavailable');
  });
});

describe('errors', () => {
  it.each([[400, 'invalid_request'], [404, 'not_found'], [429, 'rate_limited'], [500, 'unavailable']])('maps %i to %s', async (status, kind) => {
    expect(await caught(setup([loggedIn(), fail(status as number)]).client.listSessions())).toMatchObject({ kind, status, operation: 'sessions.list' });
  });
  it('redacts an echoed password, token or cookie', async () => {
    expect((await caught(setup([fail(400, `bad ${PASSWORD}`)]).client.listSessions())).message).toBe('Termix refused auth.login (HTTP 400): bad [redacted]');
    expect((await caught(setup([loggedIn(), { status: 500, body: { error: `token ${TOKEN}` } }]).client.listSessions())).message).toContain('[redacted]');
    expect((await caught(setup([cookieOnly(), fail(500, `cookie jwt=${COOKIE}`)]).client.listSessions())).message).not.toContain(COOKIE);
  });
  it('fails on an oversized success, keeps the status of an oversized refusal, and times out', async () => {
    const big = (status: number) => () => new Response('{}', { status, headers: { 'content-length': String(64 * 1024 * 1024) } });
    expect((await caught(setup([big(200)]).client.listHosts())).message).toMatch(/too large/);
    expect((await caught(setup([big(401)]).client.listHosts())).kind).toBe('unauthorized');
    const stalled = () => new Response(new ReadableStream({ pull: (c) => c.error(new DOMException('timed out', 'TimeoutError')) }));
    expect((await caught(setup([stalled]).client.listHosts())).kind).toBe('timeout');
  });
  it('parses Set-Cookie headers into a Cookie header', () => {
    expect(cookieHeader('a=1; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, b=2; HttpOnly')).toBe('a=1; b=2');
    expect(cookieHeader('')).toBeNull();
    expect(cookieHeader(null)).toBeNull();
  });
});

describe('surface', () => {
  it('has only reads, and sends only GETs after the login', async () => {
    const { client, calls } = setup([loggedIn(), { body: {} }, { body: [] }, { body: {} }, { body: [] }]);
    expect(Object.keys(client).sort()).toEqual(['listHosts', 'listSessions', 'probe']);
    await client.probe();
    await client.listHosts();
    await client.listSessions();
    expect(calls.filter((c) => c.init.method !== 'GET').map((c) => c.url.pathname)).toEqual(['/users/login']);
    for (const call of calls) expect(call.init.redirect).toBe('error');
  });
});
