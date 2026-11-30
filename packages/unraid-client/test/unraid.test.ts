import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { afterEach, describe, expect, it } from 'bun:test';

import * as unraid from '../src/index.ts';
import {
  createUnraidClient,
  summarizeGraphqlIssues,
  UNRAID_QUERIES,
  UnraidError,
  unraidArrayHealth,
  unraidIssueKind,
  type UnraidArray
} from '../src/index.ts';

const API_KEY = 'synthetic-unraid-key-0001';
const BASE = 'https://nas.example.invalid';

const host = () => ({
  data: {
    info: {
      id: 'server-1:info',
      time: '2026-09-08T12:00:00.000Z',
      os: { hostname: 'nas', release: '7.2.0', uptime: '2026-09-01T00:00:00.000Z' },
      system: { manufacturer: 'Example', model: 'NAS', virtual: false },
      versions: { core: { unraid: '7.2.0', api: '4.37.1', kernel: '6.12' } }
    }
  }
});
const disk = (over: Record<string, unknown> = {}) => ({
  id: 'server-1:disk1',
  idx: 1,
  name: 'disk1',
  device: 'sdb',
  type: 'DATA',
  status: 'DISK_OK',
  size: '1000',
  temp: 31,
  numErrors: 0,
  fsSize: '9007199254740993',
  fsFree: '400',
  fsUsed: '500',
  fsType: 'xfs',
  rotational: true,
  isSpinning: true,
  ...over
});
const array = (over: Record<string, unknown> = {}) => ({
  data: {
    array: {
      id: 'server-1:array',
      state: 'STARTED',
      capacity: { kilobytes: { free: '400', used: '500', total: '900' }, disks: { free: '1', used: '1', total: '2' } },
      parityCheckStatus: { status: 'COMPLETED', errors: 0, progress: 100, running: false, paused: false, correcting: false, date: '2026-09-01T00:00:00.000Z', duration: 3600, speed: '150 MB/s' },
      parities: [disk({ id: 'server-1:parity', idx: 0, name: 'parity', type: 'PARITY' })],
      disks: [disk()],
      caches: [],
      ...over
    }
  }
});
const containers = () => ({
  data: {
    docker: {
      id: 'server-1:docker',
      containers: [
        {
          id: 'server-1:c1',
          names: ['/media'],
          image: 'example/media:1.0.0',
          created: 1_789_000_000,
          state: 'RUNNING',
          status: 'Up 3 days',
          autoStart: true,
          isUpdateAvailable: false,
          isRebuildReady: null,
          ports: [{ ip: '192.0.2.10', privatePort: 32400, publicPort: 32400, type: 'TCP' }]
        }
      ]
    }
  }
});

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | (() => Response);
function setup(replies: Reply[], extra: Partial<unraid.UnraidOptions> = {}) {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (typeof reply === 'function') return reply();
    return new Response(reply.text ?? JSON.stringify(reply.body), { status: reply.status ?? 200, ...(reply.headers ? { headers: reply.headers } : {}) });
  };
  const client = createUnraidClient({ baseUrl: BASE, apiKey: API_KEY, fetch, rateBudget: createRateBudget({ capacity: 100, refillPerSecond: 100 }), ...extra });
  return { client, calls };
}
async function caught(promise: Promise<unknown>): Promise<UnraidError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(UnraidError);
  expect(`${JSON.stringify(error)}${String((error as Error).stack)}`).not.toContain(API_KEY);
  return error as UnraidError;
}

afterEach(() => {
  delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
});

describe('configuration', () => {
  it('requires https, accepts a /graphql URL, and refuses embedded credentials', async () => {
    const { client, calls } = setup([{ body: host() }], { baseUrl: `${BASE}/graphql/` });
    await client.readHost();
    expect(calls[0]!.url).toBe(`${BASE}/graphql`);
    expect(() => createUnraidClient({ baseUrl: 'http://nas.local', apiKey: API_KEY })).toThrow(/must use https/);
    expect(() => createUnraidClient({ baseUrl: 'https://root:pw@nas.example.invalid', apiKey: API_KEY })).toThrow(UnraidError);
    expect(() => createUnraidClient({ baseUrl: BASE, apiKey: ' ' })).toThrow(/API key/);
    expect(() => createUnraidClient({ baseUrl: BASE, apiKey: API_KEY, maxItems: 0 })).toThrow(/item limit/);
  });
});

describe('requests', () => {
  it('POSTs read-only queries with x-api-key, refusing redirects', async () => {
    const { client, calls } = setup([{ body: host() }, { body: array() }, { body: containers() }]);
    expect((await client.readHost()).value).toEqual({
      id: 'server-1:info',
      hostname: 'nas',
      time: '2026-09-08T12:00:00.000Z',
      uptime: '2026-09-01T00:00:00.000Z',
      unraidVersion: '7.2.0',
      apiVersion: '4.37.1',
      kernelVersion: '6.12',
      manufacturer: 'Example',
      model: 'NAS',
      virtual: false
    });
    const read = await client.readArray();
    expect(read.value.disks.map((d) => d.type)).toEqual(['PARITY', 'DATA']);
    expect(read.value.disks[1]).toMatchObject({ errors: '0', filesystemSizeKb: '9007199254740993', temperatureC: 31 });
    expect((await client.listContainers()).value).toEqual([
      {
        id: 'server-1:c1',
        names: ['/media'],
        image: 'example/media:1.0.0',
        created: 1_789_000_000,
        state: 'RUNNING',
        status: 'Up 3 days',
        autoStart: true,
        updateAvailable: false,
        rebuildReady: null,
        ports: [{ ip: '192.0.2.10', privatePort: 32400, publicPort: 32400, protocol: 'TCP' }]
      }
    ]);
    for (const call of calls) {
      expect(call.url).toBe(`${BASE}/graphql`);
      expect(call.init).toMatchObject({ method: 'POST', redirect: 'error' });
      expect(call.init.headers['x-api-key']).toBe(API_KEY);
      const { query } = JSON.parse(call.init.body!) as { query: string };
      expect(query.startsWith('query ')).toBe(true);
      expect(query).not.toContain(API_KEY);
    }
  });
  it('sends only queries, and no lifecycle operation', () => {
    for (const query of Object.values(UNRAID_QUERIES)) {
      expect(query.startsWith('query ')).toBe(true);
      expect(query).not.toMatch(/\b(mutation|start|stop|restart|reboot|shutdown|pause|unpause|remove|update)\b/i);
    }
    expect(Object.keys(setup([]).client).sort()).toEqual(['listContainers', 'readArray', 'readHost']);
    expect(Object.keys(unraid).filter((name) => /^(update|delete|remove|start|stop|set)/i.test(name))).toEqual([]);
  });
  it('will not send the key when this process disabled TLS verification', async () => {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    const { client, calls } = setup([{ body: host() }]);
    expect(await caught(client.readHost())).toMatchObject({ kind: 'invalid_input', message: expect.stringMatching(/TLS/) });
    expect(calls).toHaveLength(0);
  });
});

describe('GraphQL issues', () => {
  it('returns partial data with sanitized issues', async () => {
    const { client } = setup([
      { body: { ...host(), errors: [{ message: 'detail that must not cross', path: ['info', 'system', API_KEY, 999_999, 3], extensions: { code: `X-${API_KEY}`, apiKey: API_KEY } }] } }
    ]);
    const result = await client.readHost();
    expect(result.issues).toEqual([{ code: null, path: ['info', 'system', '3'] }]);
    expect(JSON.stringify(result)).not.toMatch(/synthetic|detail that/);
  });
  it('classifies a read with no data by its codes', async () => {
    const reply = (code: string) => ({ body: { data: null, errors: [{ message: `Rejected ${API_KEY}`, path: ['info'], extensions: { code } }] } });
    expect(await caught(setup([reply('FORBIDDEN')]).client.readHost())).toMatchObject({
      kind: 'forbidden',
      detail: { graphqlErrorCount: 1, graphqlErrorCodes: ['FORBIDDEN'], graphqlErrorPaths: [['info']] }
    });
    expect((await caught(setup([reply('UNAUTHENTICATED')]).client.readHost())).kind).toBe('unauthorized');
    expect((await caught(setup([reply('SOMETHING')]).client.readHost())).kind).toBe('invalid_response');
    expect(unraidIssueKind(summarizeGraphqlIssues([{ extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }]))).toBe('invalid_request');
    expect(unraidIssueKind(summarizeGraphqlIssues([{ extensions: { code: 'INTERNAL_SERVER_ERROR' } }]))).toBe('unavailable');
  });
  it('classifies a 400 that carries GraphQL errors by those errors', async () => {
    expect((await caught(setup([{ status: 400, body: { errors: [{ extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] } }]).client.readHost())).kind).toBe('invalid_request');
  });
  it('rejects a body that is not a GraphQL answer, or has the wrong shape', async () => {
    expect((await caught(setup([{ text: '<html>' }]).client.readHost())).kind).toBe('invalid_response');
    expect((await caught(setup([{ body: { data: { info: {} } } }]).client.readHost())).kind).toBe('invalid_response');
  });
});

describe('transport failures', () => {
  it('reflects no transport error text, name or code', async () => {
    const { client } = setup([
      () => {
        throw Object.assign(new Error(`failed ${API_KEY}`), { name: `Secret-${API_KEY}`, code: `Secret-${API_KEY}`, cause: { code: `Secret-${API_KEY}` } });
      }
    ]);
    const error = await caught(client.readHost());
    expect(error).toMatchObject({ kind: 'unavailable', operation: 'host.read', detail: {} });
  });
  it('reflects nothing from a failing stream', async () => {
    const { client } = setup([
      () =>
        new Response(
          new ReadableStream({
            pull: (controller) => controller.error(new Error(`stream failed ${API_KEY}`)),
            cancel: () => {
              throw new Error(`cancel failed ${API_KEY}`);
            }
          })
        )
    ]);
    expect((await caught(client.readHost())).kind).toBe('unavailable');
  });
  it('classifies a refusal by status even when its body is oversized', async () => {
    const { client } = setup([() => new Response('x'.repeat(2_048), { status: 401 })], { maxResponseBytes: 1_024 });
    expect(await caught(client.readHost())).toMatchObject({ kind: 'unauthorized', status: 401 });
  });
  it('refuses a redirect without reporting where it pointed', async () => {
    const { client } = setup([{ status: 307, text: '', headers: { location: 'https://other.example/graphql' } }]);
    const error = await caught(client.readHost());
    expect(error).toMatchObject({ status: 307, detail: { redirectRefused: true } });
    expect(JSON.stringify(error)).not.toContain('other.example');
  });
  it('enforces the size and item limits', async () => {
    expect((await caught(setup([{ text: 'x'.repeat(1_025) }], { maxResponseBytes: 1_024 }).client.readHost())).message).toMatch(/too large/);
    expect(await caught(setup([{ body: array() }], { maxItems: 1 }).client.readArray())).toMatchObject({
      kind: 'invalid_response',
      detail: { maxItems: 1, receivedItems: 2 }
    });
  });
  it('honours an AbortSignal', async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await caught(setup([{ body: host() }]).client.readHost({ signal: controller.signal }))).kind).toBe('aborted');
  });
});

describe('unraidArrayHealth', () => {
  const healthy: UnraidArray = {
    id: 'array',
    state: 'STARTED',
    capacityKilobytes: { free: '1', used: '1', total: '2' },
    capacityDisks: { free: '1', used: '1', total: '2' },
    parity: { status: 'COMPLETED', errors: 0, progress: 100, running: false, paused: false, correcting: false, date: null, duration: null, speed: null },
    disks: []
  };
  const withDisk = (over: Partial<UnraidArray['disks'][number]>): UnraidArray => ({
    ...healthy,
    disks: [{ id: 'd', index: 1, name: null, device: null, type: 'DATA', status: 'DISK_OK', sizeKb: null, filesystemSizeKb: null, filesystemFreeKb: null, filesystemUsedKb: null, filesystemType: null, temperatureC: null, errors: '0', rotational: null, spinning: null, ...over }]
  });
  it('is conservative', () => {
    expect(unraidArrayHealth(healthy)).toBe('ok');
    expect(unraidArrayHealth(healthy, [{ code: null, path: [] }])).toBe('degraded');
    expect(unraidArrayHealth({ ...healthy, state: 'STOPPED' })).toBe('degraded');
    expect(unraidArrayHealth({ ...healthy, parity: { ...healthy.parity, status: 'RUNNING' } })).toBe('degraded');
    expect(unraidArrayHealth({ ...healthy, parity: { ...healthy.parity, status: 'FAILED' } })).toBe('failing');
    expect(unraidArrayHealth(withDisk({ status: 'DISK_DSBL' }))).toBe('failing');
    expect(unraidArrayHealth(withDisk({ errors: '18446744073709551615' }))).toBe('failing');
    expect(unraidArrayHealth(withDisk({ status: 'DISK_NP' }))).toBe('ok');
  });
});
