import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { createDockhandClient, DockhandError, readSessionCookie, type DockhandOptions } from '../src/index.ts';

const PASSWORD = 'synthetic-password-value-0001';
const SESSION = 'synthetic-session-value-0002';
const HAWSER = 'synthetic-agent-token-0003';
const TLS_KEY = '-----BEGIN PRIVATE KEY-----\nsynthetic-key-material-0004\n-----END PRIVATE KEY-----';
const BASE = 'https://dockhand.example.invalid';
const SECRETS = [PASSWORD, SESSION, HAWSER, 'synthetic-key-material-0004'];

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | (() => Response);
const loggedIn = (session = SESSION): Reply => ({
  body: { success: true, user: { id: 1 } },
  headers: { 'set-cookie': `${'dockhand_session'}=${session}; Path=/; HttpOnly; SameSite=Lax` }
});
const fail = (status: number, error = 'nope', details?: string): Reply => ({ status, body: details === undefined ? { error } : { error, details } });
const environment = (extra: Record<string, unknown> = {}) => ({
  id: 1,
  name: 'host-a',
  connectionType: 'direct',
  host: '192.0.2.5',
  port: 2376,
  protocol: 'https',
  socketPath: '/var/run/docker.sock',
  tlsCa: '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----',
  tlsCert: '-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----',
  tlsKey: TLS_KEY,
  tlsSkipVerify: false,
  hawserToken: HAWSER,
  hawserLastSeen: '2026-08-13T07:00:00.000Z',
  labels: ['prod', 'eu'],
  publicIp: '203.0.113.9',
  updatedAt: '2026-08-13T07:00:00.000Z',
  ...extra
});
const container = (extra: Record<string, unknown> = {}) => ({ id: 'c0ffee0000', name: 'web', image: 'registry.example.com/web:1.2.3', state: 'running', status: 'Up 3 days', ...extra });
const stack = (extra: Record<string, unknown> = {}) => ({
  name: 'app',
  status: 'running',
  sourceType: 'git',
  containers: ['c0', 'c1'],
  containerDetails: [{ id: 'c0', state: 'running' }, { id: 'c1', state: 'exited' }],
  ...extra
});

type Extra = { [K in keyof DockhandOptions]?: DockhandOptions[K] | undefined };
function setup(replies: Reply[], extra: Extra = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (typeof reply === 'function') return reply();
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  };
  const client = createDockhandClient({
    baseUrl: BASE,
    username: 'reader',
    password: PASSWORD,
    fetch,
    rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }),
    ...(extra as Partial<DockhandOptions>)
  });
  return {
    client,
    calls,
    path: (i: number) => calls[i]!.url.pathname,
    query: (i: number) => Object.fromEntries(calls[i]!.url.searchParams),
    body: (i: number) => JSON.parse(calls[i]!.init.body ?? 'null') as unknown
  };
}

async function caught(promise: Promise<unknown>): Promise<DockhandError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(DockhandError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  return error as DockhandError;
}

describe('configuration', () => {
  it('requires https unless http is allowed for the host, and strips a trailing /api', async () => {
    const at = (baseUrl: string, extra: Partial<DockhandOptions> = {}) => () => createDockhandClient({ baseUrl, ...extra });
    expect(at('http://dockhand.lan:3000')).toThrow(/must use https/);
    expect(at('http://192.168.1.10:3000', { allowHttpHost: (host) => host === '192.168.1.10' })).not.toThrow();
    expect(at('http://localhost:3000/api', { allowLoopbackHttp: true })).not.toThrow();
    for (const url of ['https://u:p@a.example', 'https://a.example?x=1', 'https://a.example#f', 'ftp://a.example', 'nope']) expect(at(url)).toThrow(DockhandError);
    const { client, path } = setup([{ body: { authEnabled: false } }], { baseUrl: 'https://ops.example.com/dockhand/api/' });
    await client.probeSession();
    expect(path(0)).toBe('/dockhand/api/auth/session');
  });
  it('needs both halves of the login, or neither', () => {
    expect(() => createDockhandClient({ baseUrl: BASE, username: '', password: PASSWORD })).toThrow(/both/);
    expect(() => createDockhandClient({ baseUrl: BASE, username: 'reader' })).toThrow(/both/);
    expect(() => createDockhandClient({ baseUrl: BASE })).not.toThrow();
  });
});

describe('session', () => {
  it('asks how the instance is secured without logging in', async () => {
    const { client, calls, path } = setup([{ body: { authEnabled: false } }]);
    expect(await client.probeSession()).toEqual({ authenticationEnabled: false, authenticated: false });
    expect([path(0), calls.length]).toEqual(['/api/auth/session', 1]);
    expect(await setup([{ body: { authEnabled: true, user: { id: 1 } } }]).client.probeSession()).toEqual({ authenticationEnabled: true, authenticated: true });
    expect(await setup([{ body: 'nonsense' }]).client.probeSession()).toEqual({ authenticationEnabled: true, authenticated: false });
    expect(await setup([fail(401, 'Not authenticated')]).client.probeSession()).toEqual({ authenticationEnabled: true, authenticated: false });
  });
  it('logs in once, sends the session only as a cookie, and reuses it', async () => {
    const { client, calls, path, body } = setup([loggedIn(), { body: [] }, { body: [] }]);
    await client.listEnvironments();
    await client.listEnvironments();
    expect([path(0), calls[0]!.init.method, body(0)]).toEqual(['/api/auth/login', 'POST', { username: 'reader', password: PASSWORD }]);
    expect(calls[1]!.init.headers['cookie']).toBe(`dockhand_session=${SESSION}`);
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
    for (const call of calls) for (const secret of SECRETS) expect(call.url.href).not.toContain(secret);
    expect(calls.filter((c) => (c.init.body ?? '').includes(PASSWORD))).toHaveLength(1);
  });
  it('shares one login between concurrent calls', async () => {
    const { client, calls } = setup([loggedIn(), { body: [] }, { body: [] }]);
    await Promise.all([client.listEnvironments(), client.listEnvironments()]);
    expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(1);
  });
  it('sends no login or cookie when authentication is off', async () => {
    const { client, calls } = setup([{ body: [] }], { username: undefined, password: undefined });
    await client.listEnvironments();
    expect([calls.length, calls[0]!.init.headers['cookie']]).toEqual([1, undefined]);
  });
  it('logs in again once when an older session is refused', async () => {
    const { client, calls } = setup([loggedIn('first-session'), { body: [] }, fail(403, 'Access denied'), loggedIn('second-session'), { body: [environment()] }]);
    await client.listEnvironments();
    expect(await client.listEnvironments()).toHaveLength(1);
    expect(calls[4]!.init.headers['cookie']).toBe('dockhand_session=second-session');
  });
  it('logs in again once after a 401, and then gives up', async () => {
    const { client, calls } = setup([loggedIn(), fail(401), loggedIn(), fail(401)]);
    expect((await caught(client.listEnvironments())).kind).toBe('unauthorized');
    expect(calls).toHaveLength(4);
  });
  it('does not log in again for a 403 straight after a login', async () => {
    const { client, calls } = setup([loggedIn(), fail(403, 'Access denied')]);
    expect((await caught(client.listEnvironments())).kind).toBe('forbidden');
    expect(calls).toHaveLength(2);
  });
  it('reports a login without a cookie, and a lockout', async () => {
    expect(await caught(setup([{ body: { success: true } }]).client.listEnvironments())).toMatchObject({ kind: 'invalid_response', code: 'no_session_cookie' });
    const locked = await caught(setup([{ status: 429, body: { error: 'Too many attempts' }, headers: { 'retry-after': '30' } }]).client.listEnvironments());
    expect(locked).toMatchObject({ kind: 'rate_limited', code: 'login_locked_out', retryAfterMs: 30_000, operation: 'auth.login' });
    expect((await caught(setup([loggedIn(), fail(429)]).client.listEnvironments())).code).toBeNull();
  });
  it('reads the cookie only at a cookie boundary', () => {
    expect(readSessionCookie('other=1; Path=/, dockhand_session=abc; HttpOnly')).toBe('abc');
    expect(readSessionCookie('my_dockhand_session=abc')).toBeNull();
    expect(readSessionCookie(null)).toBeNull();
  });
  it('charges a login more than a read', async () => {
    const budget = createRateBudget({ capacity: 8, refillPerSecond: 0.001 });
    await setup([loggedIn(), { body: [] }], { rateBudget: budget }).client.listEnvironments();
    expect(Math.round(budget.stats().available)).toBe(3);
    const tight = setup([loggedIn(), { body: [] }], { rateBudget: createRateBudget({ capacity: 5, refillPerSecond: 0.001, maxWaitMs: 5 }) });
    await tight.client.listEnvironments();
    expect(await caught(tight.client.listEnvironments())).toMatchObject({ kind: 'rate_limited', detail: { source: 'local_rate_budget' } });
  });
});

describe('environments', () => {
  it('reads an environment with presence bits instead of secrets', async () => {
    const { client } = setup([loggedIn(), { body: [environment()] }]);
    const environments = await client.listEnvironments();
    expect(environments).toEqual([
      {
        id: '1', name: 'host-a', connectionType: 'direct', host: '192.0.2.5', port: 2376, protocol: 'https', socketPath: '/var/run/docker.sock',
        tlsConfigured: true, tlsSkipVerify: false, labels: ['prod', 'eu'], publicIp: '203.0.113.9', hawserConfigured: true,
        hawserLastSeen: '2026-08-13T07:00:00.000Z', updatedAt: '2026-08-13T07:00:00.000Z'
      }
    ]);
    const text = JSON.stringify(environments);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).not.toContain('BEGIN');
  });
  it('reports unset TLS and agent tokens, accepts a wrapped list, and skips unreadable rows', async () => {
    const skipped: unknown[] = [];
    const { client } = setup([loggedIn(), { body: { environments: [environment({ tlsCa: '', tlsCert: null, tlsKey: '', hawserToken: '', port: '2375' }), { noName: true }] } }], { onSkipped: (info) => skipped.push(info) });
    const [only, ...rest] = await client.listEnvironments();
    expect(only).toMatchObject({ tlsConfigured: false, hawserConfigured: false, port: 2375 });
    expect([rest, skipped]).toEqual([[], [{ operation: 'environments.list', index: 1 }]]);
  });
  it('rejects an answer that is no list', async () => {
    expect((await caught(setup([loggedIn(), { body: 42 }]).client.listEnvironments())).kind).toBe('invalid_response');
    expect((await caught(setup([loggedIn(), { text: '<html>' }]).client.listEnvironments())).kind).toBe('invalid_response');
  });
  it('creates with POST and returns the new environment', async () => {
    const { client, calls, path, body } = setup([loggedIn(), { status: 201, body: environment({ id: 12, name: 'host-b' }) }]);
    const created = await client.createEnvironment({ name: 'host-b', connectionType: 'direct', host: '192.0.2.9', port: 2376, tlsKey: TLS_KEY });
    expect([created.id, created.name, created.tlsConfigured]).toEqual(['12', 'host-b', true]);
    expect([path(1), calls[1]!.init.method]).toEqual(['/api/environments', 'POST']);
    expect(body(1)).toMatchObject({ name: 'host-b', connectionType: 'direct', tlsKey: TLS_KEY });
  });
  it('updates only the given fields with PUT', async () => {
    const { client, calls, path, body } = setup([loggedIn(), { body: environment({ id: 4 }) }, { body: { success: true } }]);
    expect((await client.updateEnvironment('4', { publicIp: '203.0.113.10' }))?.id).toBe('4');
    expect([path(1), calls[1]!.init.method, body(1)]).toEqual(['/api/environments/4', 'PUT', { publicIp: '203.0.113.10' }]);
    expect(await client.updateEnvironment('4', { name: 'renamed' })).toBeNull();
  });
  it('checks input before any request', async () => {
    const { client, calls } = setup([]);
    expect((await caught(client.createEnvironment({ name: 'x', connectionType: 'ssh' as 'socket' }))).kind).toBe('invalid_input');
    expect((await caught(client.createEnvironment({ name: 'x', connectionType: 'socket', labels: Array.from({ length: 11 }, (_, i) => `l${i}`) }))).message).toMatch(/at most 10/);
    expect((await caught(client.createEnvironment({ name: ' ', connectionType: 'socket' }))).kind).toBe('invalid_input');
    expect((await caught(client.updateEnvironment('', {}))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
  it('fails when a create answers without a record, and never echoes a submitted key', async () => {
    expect((await caught(setup([loggedIn(), { status: 201, body: { success: true } }]).client.createEnvironment({ name: 'x', connectionType: 'socket' }))).kind).toBe('invalid_response');
    const error = await caught(setup([loggedIn(), fail(400, 'Invalid environment', `tlsKey: ${TLS_KEY}`)]).client.createEnvironment({ name: 'x', connectionType: 'direct', tlsKey: TLS_KEY }));
    expect(error).toMatchObject({ kind: 'invalid_request', message: 'Dockhand refused environments.create (HTTP 400): Invalid environment', detail: { detailsOmitted: true } });
  });
});

describe('containers, stacks and updates', () => {
  it('reads containers for one environment', async () => {
    const { client, path, query } = setup([loggedIn(), { body: { containers: [container()] } }, { body: [] }]);
    expect(await client.listContainers('1')).toEqual([
      { id: 'c0ffee0000', environmentId: '1', name: 'web', image: 'registry.example.com/web:1.2.3', state: 'running', status: 'Up 3 days', ports: [], restartCount: null, composeProject: null, composeService: null, networks: [], health: null, createdAt: null }
    ]);
    expect([path(1), query(1)]).toEqual(['/api/containers', { env: '1', all: 'true' }]);
    await client.listContainers('3', { includeStopped: false });
    expect(query(2)).toEqual({ env: '3', all: 'false' });
  });
  it('reads ports, compose labels, networks and health, and no other labels', async () => {
    const row = container({
      ports: [{ IP: '127.0.0.1', PrivatePort: 8080, PublicPort: 18080, Type: 'tcp' }, { PrivatePort: 9000 }, { nonsense: true }],
      restartCount: 2,
      labels: { 'com.docker.compose.project': 'app', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/srv/app' },
      networks: { app_default: { ipAddress: '172.18.0.2' } },
      health: 'healthy',
      created: 1_793_331_935
    });
    const [read] = await setup([loggedIn(), { body: [row, { name: 'no id' }] }]).client.listContainers('1');
    expect(read).toMatchObject({
      ports: [{ bindAddress: '127.0.0.1', privatePort: 8080, publicPort: 18080, protocol: 'tcp' }, { bindAddress: null, privatePort: 9000, publicPort: null, protocol: 'tcp' }],
      restartCount: 2, composeProject: 'app', composeService: 'web', networks: ['app_default'], health: 'healthy', createdAt: 1_793_331_935
    });
    expect(JSON.stringify(read)).not.toContain('working_dir');
  });
  it('reads stacks with a running count, keeping unknown statuses', async () => {
    const { client, path, query } = setup([loggedIn(), { body: [stack(), stack({ name: 'b', status: 'degraded', containers: undefined })] }]);
    expect(await client.listStacks('1')).toEqual([
      { name: 'app', environmentId: '1', status: 'running', sourceType: 'git', containerCount: 2, runningContainerCount: 1 },
      { name: 'b', environmentId: '1', status: 'degraded', sourceType: 'git', containerCount: 2, runningContainerCount: 1 }
    ]);
    expect([path(1), query(1)]).toEqual(['/api/stacks', { env: '1' }]);
  });
  it('reads pending updates', async () => {
    const rows = [
      { containerId: 'a1', containerName: 'app', currentImage: 'example/app:5.1', checkedAt: '2026-11-02T05:19:35.470Z', hasImageUpdate: false, pinnedToDigest: false, newerVersion: { tag: '5.3.0', bump: 'minor', digest: 'sha256:00' } },
      { containerId: 'b2', containerName: 'db', currentImage: 'example/db:16', checkedAt: null, hasImageUpdate: true, newerVersion: null },
      { containerId: 'c3' }
    ];
    const { client, path, query } = setup([loggedIn(), { body: { environmentId: 2, pendingUpdates: rows } }, { body: [] }]);
    expect(await client.listPendingUpdates('2')).toEqual([
      { containerId: 'a1', environmentId: '2', containerName: 'app', currentImage: 'example/app:5.1', hasImageUpdate: false, pinnedToDigest: false, checkedAt: '2026-11-02T05:19:35.470Z', newerVersion: '5.3.0', newerVersionBump: 'minor' },
      { containerId: 'b2', environmentId: '2', containerName: 'db', currentImage: 'example/db:16', hasImageUpdate: true, pinnedToDigest: false, checkedAt: null, newerVersion: null, newerVersionBump: null }
    ]);
    expect([path(1), query(1)]).toEqual(['/api/containers/pending-updates', { env: '2' }]);
    expect((await caught(client.listPendingUpdates('2'))).kind).toBe('invalid_response');
  });
});

describe('errors', () => {
  it.each([[400, 'invalid_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [429, 'rate_limited'], [500, 'unavailable']])('maps %i to %s', async (status, kind) => {
    expect(await caught(setup([fail(status as number)], { username: undefined, password: undefined }).client.listStacks('1'))).toMatchObject({ kind, status });
  });
  it('redacts an echoed password or session', async () => {
    expect((await caught(setup([fail(400, `bad ${PASSWORD}`)]).client.listStacks('1'))).message).toContain('[redacted]');
    expect((await caught(setup([loggedIn(), fail(400, `bad ${SESSION}`)]).client.listStacks('1'))).message).toContain('[redacted]');
  });
  it('fails on an oversized success, keeps the status of an oversized refusal, and times out', async () => {
    const big = (status: number) => () => new Response('{}', { status, headers: { 'content-length': String(64 * 1024 * 1024) } });
    expect((await caught(setup([big(200)]).client.listEnvironments())).message).toMatch(/too large/);
    expect((await caught(setup([big(401)]).client.listEnvironments())).kind).toBe('unauthorized');
    const stalled = () => new Response(new ReadableStream({ pull: (c) => c.error(new DOMException('timed out', 'TimeoutError')) }));
    expect((await caught(setup([stalled]).client.listEnvironments())).kind).toBe('timeout');
  });
  it('refuses redirects', async () => {
    const { client, calls } = setup([loggedIn(), { body: [] }]);
    await client.listEnvironments();
    for (const call of calls) expect(call.init.redirect).toBe('error');
  });
});

describe('surface', () => {
  const FORBIDDEN = ['start', 'stop', 'restart', 'kill', 'pause', 'exec', 'deploy', 'prune', 'pull', 'push', 'remove', 'delete', 'destroy', 'logs', 'terminal'];
  it('has reads and the two environment writes, and nothing that acts on a host', async () => {
    const { client } = setup([]);
    expect(Object.keys(client).sort()).toEqual(['createEnvironment', 'listContainers', 'listEnvironments', 'listPendingUpdates', 'listStacks', 'probeSession', 'updateEnvironment']);
    const exported = Object.keys(await import('../src/index.ts'));
    for (const name of [...Object.keys(client), ...exported]) for (const verb of FORBIDDEN) expect(name.toLowerCase()).not.toContain(verb);
  });
  it('writes only to login and environments', async () => {
    const { client, calls } = setup([loggedIn(), { body: [] }, { body: [] }, { body: [] }, { body: { pendingUpdates: [] } }, { body: environment() }, { body: environment() }]);
    await client.listEnvironments();
    await client.listContainers('1');
    await client.listStacks('1');
    await client.listPendingUpdates('1');
    await client.createEnvironment({ name: 'x', connectionType: 'socket' });
    await client.updateEnvironment('1', { labels: [] });
    expect(calls.filter((c) => c.init.method !== 'GET').map((c) => `${c.init.method} ${c.url.pathname}`)).toEqual([
      'POST /api/auth/login', 'POST /api/environments', 'PUT /api/environments/1'
    ]);
  });
});
