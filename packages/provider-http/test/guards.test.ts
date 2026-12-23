import { describe, expect, it } from 'bun:test';

import {
  createHttpClient,
  isAddressLiteral,
  isPublicHost,
  normalizeBaseUrl,
  ProviderError,
  type HttpClientOptions,
  type RawFetchInit,
  type RawFetchLike,
  type ResolveHost
} from '../src/index.ts';
import { resolveHost as systemResolveHost } from '../src/node.ts';

const TOKEN = 'synthetic-token-0001';
const KEY = 'synthetic/key+0002';
const BASE = 'https://api.example.com/v1';

interface Call {
  url: string;
  init: RawFetchInit;
}

/** Answers from a table of URL to response; anything else is a plain 200. */
function setup(answers: Record<string, () => Response> = {}, extra: Partial<HttpClientOptions> = {}) {
  const calls: Call[] = [];
  const fetch: RawFetchLike = async (url, init) => {
    calls.push({ url, init });
    return answers[url]?.() ?? new Response('done');
  };
  const http = createHttpClient({
    provider: 'Acme',
    baseUrl: BASE,
    headers: { authorization: `Bearer ${TOKEN}`, 'X-Api-Key': TOKEN, cookie: `sid=${TOKEN}`, 'User-Agent': 'acme-test' },
    secrets: [TOKEN],
    redirects: {},
    fetch,
    ...extra
  });
  return { http, calls };
}

const redirect = (location: string, status = 302) => () => new Response('moved', { status, headers: { location } });

/** A one-chunk stream. Not `new Blob().stream()`: other test files replace the global `Blob` with a DOM one. */
function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    }
  });
}

/** The rejection, after checking that nothing sensitive is on it. */
async function refused(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(ProviderError);
  const text = `${JSON.stringify(error)} ${String((error as Error).stack)}`;
  for (const leak of [TOKEN, KEY, encodeURIComponent(KEY), 'sig=', 'key=', 'https://', 'http://']) {
    expect(text.split('\n    at ')[0]).not.toContain(leak);
  }
  expect((error as Error).cause).toBeUndefined();
  return error as ProviderError;
}

describe('guarded redirects', () => {
  it('stay refused unless a policy is given', async () => {
    const { http, calls } = setup();
    await http.request({ operation: 'x' });
    expect(calls[0]!.init.redirect).toBe('manual');
    const calls2: Call[] = [];
    const plain = createHttpClient({
      provider: 'Acme',
      baseUrl: BASE,
      fetch: async (url, init) => {
        calls2.push({ url, init });
        return redirect('https://api.example.com/v2')();
      }
    });
    expect((await plain.request({ operation: 'x' })).status).toBe(302);
    expect(calls2).toHaveLength(1);
    expect(calls2[0]!.init.redirect).toBe('error');
  });

  it('keeps headers on the same origin and resolves relative locations', async () => {
    const { http, calls } = setup({ [`${BASE}/a`]: redirect('../v2/a?x=1#part', 307) });
    expect((await http.request({ operation: 'x', path: '/a', headers: { 'x-extra': '1' } })).text).toBe('done');
    expect(calls[1]!.url).toBe('https://api.example.com/v2/a?x=1');
    expect(calls[1]!.init.headers).toEqual(calls[0]!.init.headers);
    expect(calls[1]!.init.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, 'x-extra': '1' });
  });

  it('drops credentials on another origin, and does not restore them on the way back', async () => {
    const { http, calls } = setup({
      [BASE]: redirect('https://files.example.net/a'),
      'https://files.example.net/a': redirect('https://api.example.com/back')
    });
    await http.request({ operation: 'x', headers: { Accept: 'text/plain', 'x-session': TOKEN } });
    const bare = { 'User-Agent': 'acme-test', Accept: 'text/plain' };
    expect(calls.map(({ url }) => url)).toEqual([BASE, 'https://files.example.net/a', 'https://api.example.com/back']);
    expect(calls[1]!.init.headers).toEqual(bare);
    expect(calls[2]!.init.headers).toEqual(bare);
  });

  it('treats another port or scheme as another origin', async () => {
    const { http, calls } = setup({ [BASE]: redirect('https://api.example.com:8443/v1') });
    await http.request({ operation: 'x' });
    expect(calls[1]!.init.headers).toEqual({ 'User-Agent': 'acme-test' });
  });

  it('refuses private hosts, plain http, embedded credentials and unusable addresses', async () => {
    for (const [location, reason] of [
      ['https://192.168.0.1/', 'private_host'],
      ['https://169.254.169.254/latest', 'private_host'],
      ['https://[::1]/', 'private_host'],
      ['https://0x7f000001/', 'private_host'],
      ['https://localhost/', 'private_host'],
      ['http://api.example.com/v1', 'not_https'],
      ['//files.example.net:notaport/', 'invalid_url'],
      ['file:///etc/hosts', 'not_https'],
      ['blob:https://api.example.com/1', 'not_https'],
      ['https://user:pass@api.example.com/', 'invalid_url']
    ] as const) {
      const { http, calls } = setup({ [BASE]: redirect(location) });
      const error = await refused(http.request({ operation: 'x' }));
      expect(error, location).toMatchObject({ kind: 'invalid_response', status: 302, detail: { refused: reason } });
      expect(calls).toHaveLength(1);
    }
  });

  it('allows a private host only as the base URL’s own, and http only where opted in', async () => {
    const lan = 'https://10.0.0.5/v1';
    const own = setup({ [lan]: redirect('/v2') }, { baseUrl: lan });
    await own.http.request({ operation: 'x' });
    expect(own.calls[1]!.url).toBe('https://10.0.0.5/v2');
    // Not by way of another host, and an http opt-in does not make a host public.
    const back = setup({ [lan]: redirect('https://files.example.net/'), 'https://files.example.net/': redirect(lan) }, { baseUrl: lan });
    expect((await refused(back.http.request({ operation: 'x' }))).detail).toEqual({ refused: 'private_host' });
    const opted = { allowHttpHost: () => true, allowLoopbackHttp: true };
    const http = setup({ [BASE]: redirect('http://files.example.net/') }, opted);
    await http.http.request({ operation: 'x' });
    expect(http.calls).toHaveLength(2);
    for (const location of ['http://10.0.0.6/', 'http://127.0.0.1:9/']) {
      const { http: client } = setup({ [BASE]: redirect(location) }, opted);
      expect((await refused(client.request({ operation: 'x' }))).detail, location).toEqual({ refused: 'private_host' });
    }
    const mock = setup({ 'http://127.0.0.1:9': redirect('http://127.0.0.1:10/') }, { baseUrl: 'http://127.0.0.1:9', allowLoopbackHttp: true });
    await mock.http.request({ operation: 'x' });
    expect(mock.calls).toHaveLength(2);
  });

  it('stops at the hop limit', async () => {
    const { http, calls } = setup({ [BASE]: redirect(BASE) }, { redirects: { maxRedirects: 2 } });
    expect((await refused(http.request({ operation: 'x' }))).detail).toEqual({ refused: 'too_many_redirects' });
    expect(calls).toHaveLength(3);
    for (const maxRedirects of [0, 1.5, 21, Number.NaN]) {
      expect(() => setup({}, { redirects: { maxRedirects } })).toThrow(ProviderError);
    }
  });

  it('refuses a cross-origin address that carries a secret, in any encoding', async () => {
    const lower = encodeURIComponent(KEY).toLowerCase();
    for (const location of [`https://files.example.net/?k=${TOKEN}`, `https://files.example.net/?k=${lower}`, `https://files.example.net/${lower}/x`]) {
      const { http, calls } = setup({ [BASE]: redirect(location) }, { secrets: [TOKEN, KEY] });
      expect((await refused(http.request({ operation: 'x' }))).detail).toEqual({ refused: 'credentials' });
      expect(calls).toHaveLength(1);
    }
  });

  it('never repeats a write except where the same origin asks for it', async () => {
    const send = (status: number, location: string, body: RawFetchInit['body'] = 'data') => {
      const world = setup({ [BASE]: redirect(location, status) });
      return { ...world, result: world.http.request({ operation: 'x', method: 'POST', body: body!, contentType: 'text/plain' }) };
    };
    const same = send(307, '/v2');
    await same.result;
    expect(same.calls[1]!.init).toMatchObject({ method: 'POST', body: 'data', headers: { 'content-type': 'text/plain' } });
    const see = send(303, 'https://files.example.net/result');
    await see.result;
    expect(see.calls[1]!.init.method).toBe('GET');
    expect(see.calls[1]!.init).not.toHaveProperty('body');
    const seeSame = send(303, '/result');
    await seeSame.result;
    expect(seeSame.calls[1]!.init.headers).not.toHaveProperty('content-type');
    expect(seeSame.calls[1]!.init.headers).toHaveProperty('authorization');
    for (const attempt of [
      send(307, 'https://files.example.net/'),
      send(308, 'https://files.example.net/'),
      send(301, '/v2'),
      send(302, '/v2'),
      send(307, '/v2', streamOf('x'))
    ]) {
      expect((await refused(attempt.result)).detail).toEqual({ refused: 'write' });
      expect(attempt.calls).toHaveLength(1);
    }
  });

  it('returns a 3xx that is not a redirect, and refuses one the runtime hides', async () => {
    const { http } = setup({ [BASE]: () => new Response(null, { status: 304 }) });
    expect((await http.request({ operation: 'x' })).status).toBe(304);
    const opaque = setup({}, { fetch: async () => ({ status: 0, text: async () => '' }) });
    expect(await refused(opaque.http.request({ operation: 'x' }))).toMatchObject({ kind: 'invalid_response', detail: { refused: 'opaque_redirect' } });
  });

  it('covers the whole chain with one timeout', async () => {
    let hops = 0;
    const { http } = setup({}, {
      timeoutMs: 60,
      redirects: { maxRedirects: 20 },
      fetch: async (_url, init) => {
        hops += 1;
        await new Promise((resolve, reject) => {
          setTimeout(resolve, 25);
          init.signal.addEventListener('abort', () => reject(new Error('x')));
        });
        return redirect(BASE)();
      }
    });
    expect((await refused(http.request({ operation: 'x' }))).kind).toBe('timeout');
    expect(hops).toBeLessThan(5);
  });
});

describe('resolveHost guard', () => {
  const table: Record<string, string[]> = {
    'api.example.com': ['8.8.8.8', '2600::1'],
    'mixed.example.net': ['8.8.8.8', 'fd00::1'],
    'lan.example.net': ['10.0.0.1'],
    'mapped.example.net': ['::ffff:127.0.0.1'],
    'empty.example.net': [],
    'alias.example.net': ['other.example.net']
  };
  const resolveHost: ResolveHost = async (hostname) => {
    const addresses = table[hostname];
    if (!addresses) throw Object.assign(new Error(`no ${hostname}?key=${KEY}`), { code: 'ENOTFOUND' });
    return addresses;
  };

  it('refuses a public name that resolves to a private address, before sending', async () => {
    for (const name of ['mixed', 'lan', 'mapped', 'empty', 'alias']) {
      const base = `https://${name}.example.net`;
      const direct = setup({}, { baseUrl: base, resolveHost });
      expect(await refused(direct.http.request({ operation: 'x' })), name).toMatchObject({ kind: 'invalid_input', detail: { refused: 'private_host' } });
      expect(direct.calls).toHaveLength(0);
      const hop = setup({ [BASE]: redirect(base) }, { resolveHost });
      expect(await refused(hop.http.request({ operation: 'x' })), name).toMatchObject({ kind: 'invalid_response', detail: { refused: 'private_host' } });
      expect(hop.calls).toHaveLength(1);
      expect((await refused(hop.http.request({ operation: 'x', url: base }))).detail).toEqual({ refused: 'private_host' });
    }
    const literal = setup({}, { baseUrl: 'https://10.0.0.5', resolveHost });
    expect((await refused(literal.http.request({ operation: 'x' }))).detail).toEqual({ refused: 'private_host' });
    const fine = setup({}, { resolveHost });
    expect((await fine.http.request({ operation: 'x' })).status).toBe(200);
  });

  it('fails closed when the name cannot be resolved, within the timeout', async () => {
    const unknown = setup({}, { baseUrl: 'https://unknown.example.net', resolveHost });
    expect(await refused(unknown.http.request({ operation: 'x' }))).toMatchObject({ kind: 'unavailable', detail: { networkCode: 'ENOTFOUND' } });
    const slow = setup({}, { resolveHost: () => new Promise(() => undefined), timeoutMs: 10 });
    expect((await refused(slow.http.request({ operation: 'x' }))).kind).toBe('timeout');
    expect([...unknown.calls, ...slow.calls]).toHaveLength(0);
  });

  it('works on its own, and with the system resolver', async () => {
    expect(await isPublicHost('api.example.com', { resolveHost })).toBe(true);
    expect(await isPublicHost('8.8.8.8', { resolveHost })).toBe(true);
    expect(await isPublicHost('[::1]', { resolveHost })).toBe(false);
    await expect(isPublicHost('api.example.com', { resolveHost, signal: AbortSignal.abort() })).rejects.toBeDefined();
    expect(['192.0.2.1', '[2001:db8::1]', '::1', 'example.com', '1.2.3', 'fe80::1%eth0'].map(isAddressLiteral)).toEqual([true, true, true, false, false, false]);
    const addresses = await systemResolveHost('localhost', { signal: new AbortController().signal });
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.every(isAddressLiteral)).toBe(true);
  });
});

describe('base URL query', () => {
  const baseUrl = `${BASE}/?key=${encodeURIComponent(KEY)}&flag&v=1`;

  it('is refused unless opted in', () => {
    expect(() => setup({}, { baseUrl })).toThrow(ProviderError);
    expect(normalizeBaseUrl(baseUrl, { provider: 'Acme', allowBaseUrlQuery: true })).toBe(`${BASE}?key=${encodeURIComponent(KEY)}&flag&v=1`);
    expect(() => normalizeBaseUrl(`${baseUrl}#x`, { provider: 'Acme', allowBaseUrlQuery: true })).toThrow('fragment');
  });

  it('merges with the request’s query, which wins', async () => {
    const { http, calls } = setup({}, { baseUrl, allowBaseUrlQuery: true });
    const key = `key=${encodeURIComponent(KEY)}`;
    expect(http.baseUrl).toBe(BASE);
    await http.request({ operation: 'x', path: '/a' });
    await http.request({ operation: 'x', path: '/a', query: { v: 2, w: 'x y', key: undefined } });
    await http.request({ operation: 'x', path: '/a?p=1', query: { w: 1 } });
    expect(calls.map(({ url }) => url)).toEqual([
      `${BASE}/a?${key}&flag&v=1`,
      `${BASE}/a?${key}&flag&v=2&w=x+y`,
      `${BASE}/a?p=1&${key}&flag&v=1&w=1`
    ]);
  });

  it('keeps its values out of errors, provider text and other origins', async () => {
    const options = { baseUrl, allowBaseUrlQuery: true };
    const down = setup({}, { ...options, fetch: async (url) => Promise.reject(new TypeError(`failed: ${url}`)) });
    expect((await refused(down.http.request({ operation: 'x' }))).kind).toBe('unavailable');
    expect(down.http.safeText(`bad ${KEY} for v=1`)).toBe('bad [redacted] for v=1');
    const { http, calls } = setup({}, { ...options, fetch: async (url, init) => {
      calls.push({ url, init });
      return redirect(`https://files.example.net/${new URL(url).search}`)();
    } });
    expect((await refused(http.request({ operation: 'x' }))).detail).toEqual({ refused: 'credentials' });
    expect(calls).toHaveLength(1);
  });

  it('does not let a path change the host', async () => {
    const { http, calls } = setup({}, { baseUrl: 'https://api.example.com' });
    for (const path of ['.evil.example', '@evil.example/', ':8443/']) {
      expect((await refused(http.request({ operation: 'x', path }))).detail, path).toEqual({ refused: 'invalid_url' });
    }
    expect(calls).toHaveLength(0);
  });
});

describe('raw bodies', () => {
  it('sends strings, bytes and blobs as they are, with their own content type', async () => {
    const { http, calls } = setup({}, { headers: { authorization: TOKEN, 'Content-Type': 'application/json' } });
    const bytes = new Uint8Array([1, 2, 3]);
    const send = (request: object) => http.request({ operation: 'x', method: 'PUT', ...request });
    await send({ body: 'a=1', contentType: 'application/x-www-form-urlencoded' });
    await send({ body: bytes, headers: { 'Content-Type': 'image/png' } });
    await send({ body: bytes.buffer, headers: { 'Content-Type': 'image/png' }, contentType: 'image/gif' });
    await send({ body: new Blob(['x'], { type: 'text/csv' }) });
    await send({ body: Buffer.from('x') });
    expect(calls.map(({ init }) => init.headers)).toEqual([
      { authorization: TOKEN, 'content-type': 'application/x-www-form-urlencoded' },
      { authorization: TOKEN, 'content-type': 'image/png' },
      { authorization: TOKEN, 'content-type': 'image/gif' },
      { authorization: TOKEN, 'content-type': expect.stringContaining('text/csv') as unknown as string },
      { authorization: TOKEN }
    ]);
    expect(calls[1]!.init.body).toBe(bytes);
    expect(calls[1]!.init).not.toHaveProperty('duplex');
  });

  it('sends a stream with duplex half, once', async () => {
    const { http, calls } = setup({}, {});
    const body = streamOf('streamed');
    await http.request({ operation: 'x', method: 'POST', body, contentType: 'application/octet-stream' });
    expect(calls[0]!.init).toMatchObject({ duplex: 'half', headers: { 'content-type': 'application/octet-stream' } });
    expect(calls[0]!.init.body).toBe(body);
    const down = setup({}, { fetch: async () => Promise.reject(new Error('x')) });
    expect((await refused(down.http.request({ operation: 'x', method: 'POST', body: 'x', contentType: 'text/plain' }))).kind).toBe('unavailable');
  });

  it('refuses what it cannot send, before sending', async () => {
    const { http, calls } = setup();
    const locked = streamOf('x');
    locked.getReader();
    for (const request of [
      { method: 'POST', body: 'no type' },
      { method: 'POST', body: 'x', contentType: 'text/plain\r\nx: 1' },
      { method: 'POST', body: 'x', contentType: 'text/plain', json: {} },
      { method: 'POST', body: { plain: 'object' } },
      { method: 'POST', body: locked },
      { body: new Uint8Array(1) },
      { contentType: 'text/plain' }
    ]) {
      expect((await refused(http.request({ operation: 'x', ...request } as never))).kind).toBe('invalid_input');
    }
    expect(calls).toHaveLength(0);
  });

  it('reaches a real server through fetch', async () => {
    const seen: unknown[] = [];
    using server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/from') return new Response(null, { status: 307, headers: { location: '/to' } });
        seen.push([pathname, request.headers.get('content-type'), await request.text()]);
        return new Response('ok');
      }
    });
    const http = createHttpClient({ provider: 'Acme', baseUrl: `http://127.0.0.1:${server.port}`, allowLoopbackHttp: true, redirects: {} });
    await http.request({ operation: 'x', method: 'POST', path: '/from', body: 'raw', contentType: 'text/xml' });
    await http.request({ operation: 'x', method: 'PUT', path: '/up', body: streamOf('streamed'), contentType: 'image/png' });
    expect(seen).toEqual([['/to', 'text/xml', 'raw'], ['/up', 'image/png', 'streamed']]);
  });
});

describe('absolute URLs', () => {
  const PRESIGNED = 'https://bucket.example.net/a%2Fb.png?sig=synthetic%2fsignature&x-id=Put';

  it('carry none of the client’s credentials and keep the URL as signed', async () => {
    const { http, calls } = setup({}, { baseUrl: `${BASE}?key=${KEY}`, allowBaseUrlQuery: true });
    await http.request({ operation: 'upload', method: 'PUT', url: PRESIGNED, headers: { 'x-meta': '1' }, body: new Uint8Array(2), contentType: 'image/png' });
    expect(calls[0]!.url).toBe(PRESIGNED);
    expect(calls[0]!.init.headers).toEqual({ 'x-meta': '1', 'content-type': 'image/png' });
    // Not even on the client's own origin.
    await http.request({ operation: 'x', url: 'https://api.example.com/other', query: { a: 1 } });
    expect(calls[1]).toMatchObject({ url: 'https://api.example.com/other?a=1', init: { headers: {} } });
    expect(JSON.stringify(calls)).not.toContain(TOKEN);
  });

  it('stay under the guards, the timeout and the byte limit', async () => {
    const { http, calls } = setup();
    for (const [url, reason] of [
      ['http://bucket.example.net/?sig=1', 'not_https'],
      ['https://10.0.0.1/?sig=1', 'private_host'],
      ['https://u:p@bucket.example.net/?sig=1', 'invalid_url'],
      ['/relative?sig=1', 'invalid_url']
    ] as const) {
      expect(await refused(http.request({ operation: 'x', url })), url).toMatchObject({ kind: 'invalid_input', detail: { refused: reason } });
    }
    expect((await refused(http.request({ operation: 'x', url: PRESIGNED, path: '/a' }))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
    const small = setup({}, { maxResponseBytes: 2 });
    expect((await refused(small.http.request({ operation: 'x', url: PRESIGNED }))).kind).toBe('invalid_response');
    const hang = setup({}, { timeoutMs: 10, fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error(PRESIGNED)))) });
    expect((await refused(hang.http.request({ operation: 'x', url: PRESIGNED }))).kind).toBe('timeout');
    const own = setup({}, { baseUrl: 'https://10.0.0.5' });
    await own.http.request({ operation: 'x', url: 'https://10.0.0.5/upload' });
    expect(own.calls).toHaveLength(1);
  });
});
