import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { createPangolinClient, isTailnetHostname, PangolinError, pangolinErrorKind, readPangolinEnvelope } from '../src/index.ts';

const SECRET = 'synthetic-secret-value-0001';
const BASE = 'https://pangolin-api.example.invalid';
type Reply = { status?: number; body?: unknown; text?: string };
const env = (data: unknown): Reply => ({ body: { data, success: true, error: false, message: '', status: 200 } });
const bad = (status: number, message = 'nope', http = status): Reply => ({ status: http, body: { data: null, success: false, error: true, message, status } });
const page = (key: string, rows: unknown[], total: unknown = rows.length) => env({ [key]: rows, pagination: { total } });

function setup(replies: Reply[], extra = {}) {
  const calls: Array<{ url: URL; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  const client = createPangolinClient({ baseUrl: BASE, apiKeyId: 'id', apiKeySecret: SECRET, orgId: 'acme', fetch, rateBudget: createRateBudget({ capacity: 1000, refillPerSecond: 1000 }), ...extra });
  return { client, calls, path: (i: number) => calls[i]!.url.pathname, query: (i: number) => Object.fromEntries(calls[i]!.url.searchParams) };
}
async function caught(promise: Promise<unknown>): Promise<PangolinError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(PangolinError);
  expect(`${JSON.stringify(error)}${String((error as Error).stack)}`).not.toContain(SECRET);
  return error as PangolinError;
}

describe('configuration', () => {
  it('requires https, except opted-in MagicDNS names', () => {
    const at = (baseUrl: string, extra = {}) => () => createPangolinClient({ baseUrl, apiKeyId: 'i', apiKeySecret: 's', ...extra });
    expect(at('http://hub.tailnet-name.ts.net:3003')).toThrow(/must use https/);
    expect(at('http://hub.tailnet-name.ts.net:3003', { allowTailnetHttp: true })).not.toThrow();
    for (const host of ['ts.net.example.com', 'example-ts.net', '.ts.net', 'ts.net']) expect(isTailnetHostname(host), host).toBe(false);
    for (const url of ['nope', 'https://u:p@a.example', 'https://a.example?x=1', 'https://a.example#f']) expect(at(url)).toThrow(PangolinError);
    expect(() => createPangolinClient({ baseUrl: BASE, apiKeyId: '', apiKeySecret: 's' })).toThrow(/API key id/);
  });
  it('needs an organization for organization calls', async () => {
    const { client, calls } = setup([], { orgId: undefined });
    expect((await caught(client.listSites())).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
});

describe('envelope', () => {
  it('decides success, and its status outranks the transport status', async () => {
    const error = await caught(setup([bad(401, 'Unauthorized', 200)]).client.listOrgs());
    expect(error).toMatchObject({ kind: 'unauthorized', status: 200, detail: { envelopeStatus: 401 } });
    expect((await caught(setup([{ text: '<!DOCTYPE html>' }]).client.listOrgs())).message).toContain('not the dashboard');
    expect(readPangolinEnvelope('<html>')).toEqual({ success: null, error: null, message: null, status: null, data: null });
    expect(pangolinErrorKind(200, readPangolinEnvelope({ success: false }))).toBe('invalid_request');
  });
  it.each([[400, 'invalid_request'], [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [409, 'invalid_request'], [429, 'rate_limited'], [500, 'unavailable']])('maps %i to %s', async (status, kind) => {
    expect((await caught(setup([bad(status as number)]).client.listOrgs())).kind).toBe(kind as never);
  });
  it('redacts an echoed secret', async () => {
    expect((await caught(setup([bad(400, `key ${SECRET}`)]).client.listOrgs())).message).toContain('[redacted]');
  });
});

describe('lists', () => {
  it('signs requests, and uses page paging for sites and resources', async () => {
    const { client, calls, path, query } = setup([page('sites', [{ siteId: 1, niceId: 's', online: 1, address: '10.0.0.2' }])]);
    expect(await client.listSites()).toEqual([{ siteId: 1, niceId: 's', orgId: null, name: null, type: null, online: true, address: '10.0.0.2', subnet: null, endpoint: null, listenPort: null, status: null }]);
    expect(calls[0]!.init.headers['authorization']).toBe(`Bearer id.${SECRET}`);
    expect([path(0), query(0)]).toEqual(['/v1/org/acme/sites', { pageSize: '500', page: '1' }]);
  });
  it('follows the total across pages', async () => {
    const { client, query } = setup([page('resources', [{ resourceId: 1 }, { resourceId: 2 }], 3), page('resources', [{ resourceId: '3' }], 3)]);
    expect((await client.listResources()).map((r) => r.resourceId)).toEqual([1, 2, 3]);
    expect(query(1)).toEqual({ pageSize: '500', page: '2' });
  });
  it.each([
    ['listOrgs', 'orgs', '/v1/orgs', [], 'orgId', (i: number) => `o${i}`],
    ['listDomains', 'domains', '/v1/org/acme/domains', [], 'domainId', (i: number) => `d${i}`],
    ['listTargets', 'targets', '/v1/resource/10/targets', ['10'], 'targetId', (i: number) => i],
    ['listRules', 'rules', '/v1/resource/10/rules', ['10'], 'ruleId', (i: number) => i]
  ])('%s pages by offset, which those strict handlers require', async (method, key, expected, args, idField, id) => {
    const row = (i: number) => ({ [idField as string]: (id as (i: number) => unknown)(i) });
    const { client, path, query } = setup([page(key as string, [row(1), row(2)], '3'), page(key as string, [row(3)], '3')]);
    const call = (client as unknown as Record<string, (...a: unknown[]) => Promise<unknown[]>>)[method as string]!;
    expect(await call(...(args as unknown[]))).toHaveLength(3);
    expect([path(0), query(0), query(1)]).toEqual([expected as string, { limit: '500', offset: '0' }, { limit: '500', offset: '2' }]);
  });
  it('reads one page without pagination, and reports rows it had to skip', async () => {
    const skipped: unknown[] = [];
    const { client, calls } = setup([env({ orgs: [{ orgId: 'a' }, { name: 'no id' }] })], { onSkipped: (s: unknown) => skipped.push(s) });
    expect(await client.listOrgs()).toEqual([{ orgId: 'a', name: null }]);
    expect(skipped).toEqual([{ operation: 'orgs.list', index: 1 }]);
    expect(calls).toHaveLength(1);
  });
  it('without a total, reads on after a full page and stops at a short one', async () => {
    const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ siteId: from + i }));
    const { client, calls, query } = setup([env({ sites: rows(1, 500) }), env({ sites: rows(501, 3) })]);
    expect(await client.listSites()).toHaveLength(503);
    expect(calls).toHaveLength(2);
    expect(query(1)).toEqual({ pageSize: '500', page: '2' });
  });
  it('fails rather than looping or returning a partial list when paging is ignored', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ siteId: i }));
    const error = await caught(setup([env({ sites: rows }), env({ sites: rows })]).client.listSites());
    expect(error).toMatchObject({ kind: 'invalid_response', operation: 'sites.list' });
    expect(error.message).toContain('repeated');
    const endless = Array.from({ length: 60 }, (_, n) => page('orgs', [{ orgId: `o${n}` }], 1000));
    expect((await caught(setup(endless).client.listOrgs())).message).toContain('did not end');
  });
  it('ignores a total that is not a count', async () => {
    const { client, calls } = setup([page('orgs', [{ orgId: 'a' }], ''), page('orgs', [], '')]);
    expect(await client.listOrgs()).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('carries embedded targets', async () => {
    const { client } = setup([page('resources', [{ resourceId: 1, sso: 1, emailWhitelistEnabled: 0, targets: [{ targetId: 9, siteId: 4, siteName: 's', ip: 'app', port: 80, enabled: true }, 'garbage'] }])]);
    const [resource] = await client.listResources();
    expect(resource).toMatchObject({ sso: true, emailWhitelistEnabled: false });
    expect(resource!.targets).toEqual([{ targetId: 9, siteId: 4, siteName: 's', ip: 'app', port: 80, enabled: true, healthStatus: null }]);
  });
  it('reads DNS records from a bare array and rejects wrong shapes', async () => {
    expect(await setup([env([{ id: 1, recordType: 'A', value: '203.0.113.1', verified: 1 }])]).client.listDomainDnsRecords('d')).toMatchObject([{ recordType: 'A', verified: true }]);
    expect((await caught(setup([env({ nope: [] })]).client.listSites())).kind).toBe('invalid_response');
  });
});

describe('single reads', () => {
  it('picks the path by identifier and turns 404 into null', async () => {
    const byId = setup([env({ siteId: 1 })], { orgId: undefined });
    expect((await byId.client.getSite('1'))?.siteId).toBe(1);
    expect(byId.path(0)).toBe('/v1/site/1');
    const byName = setup([env({ niceId: 'a b' })]);
    await byName.client.getSite('a b');
    expect(byName.path(0)).toBe('/v1/org/acme/site/a%20b');
    expect(await setup([bad(404)]).client.getResource('9')).toBeNull();
  });
  it('probes cheaply', async () => {
    const { client, query } = setup([page('sites', [{}], 63)]);
    expect(await client.probe()).toEqual({ authenticated: true, count: 63 });
    expect(query(0)).toEqual({ pageSize: '1', page: '1' });
    expect(await setup([bad(403)]).client.probe()).toEqual({ authenticated: false, count: null });
    const sites = Array.from({ length: 25 }, (_, i) => ({ siteId: i + 1 }));
    const untotalled = setup([env({ sites: sites.slice(0, 1) }), env({ sites })]);
    expect(await untotalled.client.probe()).toEqual({ authenticated: true, count: 25 });
    expect(untotalled.query(1)).toEqual({ pageSize: '500', page: '1' });
    const orgs = setup([env({ orgs: [{ orgId: 'a' }] }), env({ orgs: [{ orgId: 'a' }, { orgId: 'b' }] })], { orgId: undefined });
    expect(await orgs.client.probe()).toEqual({ authenticated: true, count: 2 });
    expect(orgs.query(0)).toEqual({ limit: '1', offset: '0' });
    expect((await caught(setup([bad(503)]).client.probe())).kind).toBe('unavailable');
  });
});

describe('writes', () => {
  const rule = { action: 'ACCEPT', match: 'CIDR', value: '203.0.113.7/32', priority: 7, enabled: false };
  it('creates with PUT and updates with POST, always sending a whole rule', async () => {
    const { client, calls, path } = setup([env({ resourceId: 99 }), env({ targetId: 55 }), env({ ruleId: 77 }), env({ ruleId: 77 })]);
    await client.createResource({ name: 'app', domainId: 'd', subdomain: null, mode: 'http' });
    await client.createTarget('10', { siteId: '1', ip: '192.0.2.1', port: 3000 });
    await client.createRule('10', rule);
    await client.updateRule('10', '77', { ...rule, extra: 'dropped' } as never);
    expect(calls.map(({ init }, i) => `${init.method} ${path(i)}`)).toEqual(['PUT /v1/org/acme/resource', 'PUT /v1/resource/10/target', 'PUT /v1/resource/10/rule', 'POST /v1/resource/10/rule/77']);
    expect(JSON.parse(calls[1]!.init.body!)).toEqual({ siteId: 1, ip: '192.0.2.1', port: 3000 });
    expect(JSON.parse(calls[3]!.init.body!)).toEqual(rule);
  });
  it('reports a write refused inside HTTP 200, and one whose confirmation is unreadable', async () => {
    expect(await caught(setup([bad(409, 'exists', 200)]).client.createRule('1', rule))).toMatchObject({ kind: 'invalid_request' });
    expect(await caught(setup([env(null)]).client.createRule('1', rule))).toMatchObject({ kind: 'invalid_response', retryable: false });
  });
  it('updates a resource with POST, sending only the fields given', async () => {
    const { client, calls, path } = setup([env({ resourceId: 10, name: 'new', sso: true }), env({ resourceId: 10 })]);
    expect(await client.updateResource('10', { name: 'new', sso: true, extra: 'dropped' } as never)).toMatchObject({ name: 'new', sso: true });
    await client.updateResource('10', { domainId: 'd', subdomain: null, applyRules: false });
    expect(calls.map(({ init }, i) => `${init.method} ${path(i)}`)).toEqual(['POST /v1/resource/10', 'POST /v1/resource/10']);
    expect(calls.map(({ init }) => JSON.parse(init.body!))).toEqual([{ name: 'new', sso: true }, { domainId: 'd', subdomain: null, applyRules: false }]);
  });
  it('refuses an empty update, or half a domain move, without sending', async () => {
    const { client, calls } = setup([]);
    for (const input of [{}, { domainId: 'd' }, { subdomain: 'app' }]) {
      expect((await caught(client.updateResource('10', input))).kind).toBe('invalid_input');
    }
    expect(calls).toHaveLength(0);
  });
  it('reports a refused update', async () => {
    expect(await caught(setup([bad(409, 'exists')]).client.updateResource('10', { niceId: 'taken' }))).toMatchObject({ kind: 'invalid_request', operation: 'resources.update' });
  });
  it('lists the roles of a resource', async () => {
    const skipped: unknown[] = [];
    const { client, path, query } = setup([env({ roles: [{ roleId: 1, name: 'Admin', description: null, isAdmin: 1 }, { roleId: '2', name: 'Member' }, 'garbage'] })], { onSkipped: (s: unknown) => skipped.push(s) });
    expect(await client.listResourceRoles('10')).toEqual([
      { roleId: 1, name: 'Admin', description: null, isAdmin: true },
      { roleId: 2, name: 'Member', description: null, isAdmin: false }
    ]);
    expect([path(0), query(0)]).toEqual(['/v1/resource/10/roles', {}]);
    expect(skipped).toEqual([{ operation: 'resources.roles.list', index: 2 }]);
    expect((await caught(setup([env({})]).client.listResourceRoles('10'))).kind).toBe('invalid_response');
  });
  it('replaces the roles of a resource, including with none', async () => {
    const created: Reply = { status: 201, body: { data: {}, success: true, error: false, message: '', status: 201 } };
    const { client, calls, path } = setup([created, created]);
    await client.setResourceRoles('10', [2, '3']);
    await client.setResourceRoles('10', []);
    expect([calls[0]!.init.method, path(0)]).toEqual(['POST', '/v1/resource/10/roles']);
    expect(calls.map(({ init }) => JSON.parse(init.body!))).toEqual([{ roleIds: [2, 3] }, { roleIds: [] }]);
  });
  it('refuses bad role ids without sending, and reports a refused role change', async () => {
    const { client, calls } = setup([]);
    for (const id of ['', 'x', 0, -1, 1.5]) expect((await caught(client.setResourceRoles('10', [id]))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
    expect((await caught(setup([bad(400, 'Admin role cannot be assigned')]).client.setResourceRoles('10', [1]))).kind).toBe('invalid_request');
  });
  it('never deletes', () => {
    expect(Object.keys(setup([]).client).filter((name) => /delete|remove/i.test(name))).toEqual([]);
  });
});
