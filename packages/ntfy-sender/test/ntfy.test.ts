import { createRateBudget, type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import { createNtfySender, NtfyError, type NtfyPublishOptions, type NtfySenderOptions } from '../src/index.ts';

const TOKEN = 'synthetic-token-0001';
const BASE = 'https://ntfy.example.com';
const TOPIC = 'synthetic-topic-0001';
const MESSAGE = 'synthetic message body 0001';
const TITLE = 'synthetic title 0001';
type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
const published = (over: Record<string, unknown> = {}): Reply => ({
  body: { id: 'abc123', time: 1_800_000_000, expires: 1_800_043_200, event: 'message', topic: TOPIC, message: MESSAGE, ...over }
});

function setup(replies: Reply[], extra: Partial<NtfySenderOptions> = {}) {
  const calls: Array<{ url: string; init: FetchInit }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    return new Response(reply.text ?? JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      ...(reply.headers ? { headers: reply.headers } : {})
    });
  };
  const publish = createNtfySender({ baseUrl: BASE, token: TOKEN, fetch, ...extra });
  return { publish, calls, sent: (i = 0) => JSON.parse(calls[i]!.init.body!) as Record<string, unknown> };
}

async function caught(promise: Promise<unknown>): Promise<NtfyError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(NtfyError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}${String((error as Error).cause)}`;
  for (const secret of [TOKEN, TOPIC, MESSAGE, TITLE]) expect(text).not.toContain(secret);
  return error as NtfyError;
}

describe('configuration', () => {
  it('requires https unless http is allowed for the host', () => {
    expect(() => createNtfySender({ baseUrl: 'http://ntfy.lan' })).toThrow(/must use https/);
    expect(() => createNtfySender({ baseUrl: 'http://ntfy.lan', allowHttpHost: (host) => host === 'ntfy.lan' })).not.toThrow();
    expect(() => createNtfySender({ baseUrl: 'http://127.0.0.1:8080', allowLoopbackHttp: true })).not.toThrow();
    for (const baseUrl of ['nope', `https://u:${TOKEN}@ntfy.example.com`, `${BASE}?auth=${TOKEN}`, `${BASE}#f`]) {
      let error: unknown;
      try {
        createNtfySender({ baseUrl });
      } catch (reason) {
        error = reason;
      }
      expect(error).toBeInstanceOf(NtfyError);
      expect(JSON.stringify(error)).not.toContain(TOKEN);
    }
  });
  it('refuses a token that cannot be a header value', () => {
    for (const token of ['', '  ', `${TOKEN}\r\nx: y`, `${TOKEN} two`, `${TOKEN}é`]) {
      expect(() => createNtfySender({ baseUrl: BASE, token })).toThrow(NtfyError);
      expect(() => createNtfySender({ baseUrl: BASE, token })).not.toThrow(TOKEN);
    }
  });
});

describe('publish', () => {
  it('posts JSON to the server root with the token only in the header', async () => {
    const { publish, calls, sent } = setup([published()]);
    expect(await publish(TOPIC, MESSAGE)).toEqual({ id: 'abc123', time: 1_800_000_000, topic: TOPIC });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(`${BASE}/`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(init.headers['content-type']).toBe('application/json');
    expect(init.body).not.toContain(TOKEN);
    expect(sent()).toEqual({ topic: TOPIC, message: MESSAGE });
  });
  it('sends no authorization without a token, and keeps a path prefix', async () => {
    const calls: Array<{ url: string; init: FetchInit }> = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return new Response('{}');
    };
    await createNtfySender({ baseUrl: `${BASE}/push/`, fetch })(TOPIC, MESSAGE);
    expect(calls[0]!.url).toBe(`${BASE}/push/`);
    expect(calls[0]!.init.headers['authorization']).toBeUndefined();
  });
  it('sends every option in the JSON publish shape', async () => {
    const options: NtfyPublishOptions = {
      title: TITLE,
      priority: 'high',
      tags: ['warning', 'disk'],
      click: 'mailto:ops@example.com',
      markdown: true,
      delay: '30m',
      icon: 'https://example.com/icon.png',
      attach: 'https://example.com/report.txt',
      filename: 'report.txt',
      actions: [
        { action: 'view', label: 'Open', url: 'https://example.com/', clear: true },
        { action: 'http', label: 'Run', url: 'https://example.net/run', method: 'PUT', headers: { 'x-a': 'b' }, body: '{}' },
        { action: 'copy', label: 'Copy', value: '123' }
      ]
    };
    const { publish, sent } = setup([published()]);
    await publish(TOPIC, MESSAGE, { ...options, signal: new AbortController().signal });
    expect(sent()).toEqual({ topic: TOPIC, message: MESSAGE, ...options, priority: 4 });
  });
  it.each([
    [1, 1], [5, 5], ['min', 1], ['low', 2], ['default', 3], ['high', 4], ['max', 5], ['urgent', 5]
  ] as const)('sends priority %p as %p', async (priority, expected) => {
    const { publish, sent } = setup([published()]);
    await publish(TOPIC, MESSAGE, { priority });
    expect(sent()['priority']).toBe(expected);
  });
  it('leaves out an empty message when there is a title, and empty tags', async () => {
    const { publish, sent } = setup([published()]);
    await publish(TOPIC, '', { title: TITLE, tags: [], actions: [{ action: 'broadcast', label: 'Go', extras: { a: 'b' } }] });
    expect(sent()).toEqual({ topic: TOPIC, title: TITLE, actions: [{ action: 'broadcast', label: 'Go', extras: { a: 'b' } }] });
  });
  it('reports what the server did not state as null', async () => {
    const { publish } = setup([{ body: {} }]);
    expect(await publish(TOPIC, MESSAGE)).toEqual({ id: null, time: null, topic: null });
  });

  it.each(['', 'a/b', 'a b', 'a.b', 'é', 'x'.repeat(65)])('refuses the topic %p without a request', async (topic) => {
    const { publish, calls } = setup([]);
    expect((await caught(publish(topic, MESSAGE))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
  it('accepts a 64 character topic', async () => {
    const { publish } = setup([published()]);
    await publish(`A_-9${'x'.repeat(60)}`, MESSAGE);
  });
  it.each([
    { priority: 0 },
    { priority: 6 },
    { priority: 2.5 },
    { priority: 'loud' },
    { title: '  ' },
    { title: `${TITLE}\nmore` },
    { tags: ['a,b'] },
    { tags: [''] },
    { click: 'not a uri' },
    { icon: 'file:///icon.png' },
    { attach: 'ftp://example.com/a' },
    { delay: '' },
    { email: 'ops@example.com' },
    { actions: [{ action: 'view', label: 'Open' }] },
    { actions: [{ action: 'http', label: TOKEN, url: 'mailto:ops@example.com' }] },
    { actions: [{ action: 'shell', label: 'x' }] },
    { actions: Array.from({ length: 4 }, () => ({ action: 'copy', label: 'c', value: 'v' })) }
  ])('refuses the options %p without a request', async (options) => {
    const { publish, calls } = setup([]);
    expect((await caught(publish(TOPIC, MESSAGE, options as NtfyPublishOptions))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
  it('needs a message or a title', async () => {
    const { publish, calls } = setup([]);
    for (const message of ['', ' \n']) {
      expect((await caught(publish(TOPIC, message))).message).toMatch(/message or a title/);
    }
    expect((await caught(publish(TOPIC, 7 as never, { title: TITLE }))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
});

describe('failures', () => {
  it.each([
    [400, 'invalid_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [413, 'invalid_request'],
    [429, 'rate_limited'],
    [500, 'unavailable']
  ] as const)('maps HTTP %p to %p, quoting nothing and sending once', async (status, kind) => {
    const echo = `${TOKEN} ${TOPIC} ${MESSAGE} ${TITLE}`;
    const { publish, calls } = setup([{ status, body: { code: status * 100 + 1, http: status, error: echo } }]);
    const error = await caught(publish(TOPIC, MESSAGE, { title: TITLE }));
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
    expect(error.providerCode).toBe(String(status * 100 + 1));
    expect(error.operation).toBe('messages.publish');
    expect(calls).toHaveLength(1);
  });
  it('keeps Retry-After and copes with a refusal that is not JSON', async () => {
    const { publish } = setup([{ status: 429, text: `<html>${TOKEN}</html>`, headers: { 'retry-after': '5' } }]);
    const error = await caught(publish(TOPIC, MESSAGE));
    expect(error.retryAfterMs).toBe(5000);
    expect(error.providerCode).toBeNull();
  });
  it.each([`<html>${MESSAGE}</html>`, '[]', 'null', `{"time":"${MESSAGE}"}`])(
    'rejects the success body %p as invalid_response',
    async (text) => {
      expect((await caught(setup([{ text }]).publish(TOPIC, MESSAGE))).kind).toBe('invalid_response');
    }
  );
  it('drops the transport error, which can quote the request', async () => {
    let calls = 0;
    const fetch: FetchLike = async () => {
      calls += 1;
      throw new Error(`failed: ${TOKEN} ${MESSAGE}`);
    };
    const error = await caught(createNtfySender({ baseUrl: BASE, token: TOKEN, fetch })(TOPIC, MESSAGE));
    expect(error.kind).toBe('unavailable');
    expect(calls).toBe(1);
  });
  const hang: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  it('honours the AbortSignal, before and during a request', async () => {
    const before = setup([]);
    expect((await caught(before.publish(TOPIC, MESSAGE, { signal: AbortSignal.abort() }))).kind).toBe('aborted');
    expect(before.calls).toHaveLength(0);
    const controller = new AbortController();
    const pending = createNtfySender({ baseUrl: BASE, fetch: hang })(TOPIC, MESSAGE, { signal: controller.signal });
    setTimeout(() => controller.abort(), 1);
    expect((await caught(pending)).kind).toBe('aborted');
  });
  it('times out', async () => {
    const publish = createNtfySender({ baseUrl: BASE, fetch: hang, timeoutMs: 5 });
    expect((await caught(publish(TOPIC, MESSAGE))).kind).toBe('timeout');
  });
  it('uses a rate budget the caller shares', async () => {
    const rateBudget = createRateBudget({ capacity: 1, refillPerSecond: 0.001 });
    const { publish, calls } = setup([published()], { rateBudget });
    await publish(TOPIC, MESSAGE);
    expect((await caught(publish(TOPIC, MESSAGE))).kind).toBe('rate_limited');
    expect(calls).toHaveLength(1);
  });
});
