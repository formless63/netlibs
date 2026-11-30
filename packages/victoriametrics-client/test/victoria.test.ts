import { type FetchInit, type FetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import {
  createVictoriaLogsClient,
  createVictoriaMetricsClient,
  logsqlRegexLiteral,
  logsqlString,
  parseNdjson,
  promRegexLiteral,
  promString,
  readVictoriaErrorText,
  VictoriaError
} from '../src/index.ts';

const TOKEN = 'synthetic-bearer-0001';
const PASSWORD = 'synthetic-password-0001';
const METRICS = 'https://metrics.example.invalid';
const LOGS = 'https://logs.example.invalid';

const vector = JSON.stringify({
  status: 'success',
  data: {
    resultType: 'vector',
    result: ['host-a', 'host-b', 'host-c'].map((host) => ({ metric: { __name__: 'up', host, job: 'node' }, value: [1_793_599_069, '1'] }))
  }
});
const matrix = JSON.stringify({
  status: 'success',
  data: {
    resultType: 'matrix',
    result: [
      { metric: { host: 'host-a' }, values: [[1_793_595_469, '5.32'], [1_793_596_069, 'NaN'], [1_793_596_669, '+Inf'], [1_793_597_269, '5.1']] },
      { metric: { host: 'host-b' }, values: [] }
    ]
  }
});
const ndjson = [
  JSON.stringify({ _msg: 'disk ok', _stream: '{host="host-a"}', _stream_id: '01', _time: '2026-11-02T03:49:35Z', host: 'host-a', level: 'info' }),
  JSON.stringify({ _msg: 'link down', _time: '2026-11-02T05:01:16Z', hostname: 'host-b', priority: 6, ok: true, nested: { dropped: 1 } }),
  ''
].join('\n');

function stub(status: number, body: string, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init: FetchInit; form: URLSearchParams }> = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init, form: new URLSearchParams(init.body ?? '') });
    return new Response(body, { status, headers });
  };
  return { fetch, calls };
}

async function caught(promise: Promise<unknown>): Promise<VictoriaError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(VictoriaError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}`;
  for (const secret of [TOKEN, PASSWORD]) expect(text).not.toContain(secret);
  return error as VictoriaError;
}

describe('configuration', () => {
  it('requires https unless allowed, and never sends credentials over http', () => {
    expect(() => createVictoriaMetricsClient({ baseUrl: 'http://metrics.lan:8428' })).toThrow(/must use https/);
    expect(() => createVictoriaMetricsClient({ baseUrl: 'http://metrics.lan:8428', allowHttpHost: () => true })).not.toThrow();
    expect(() => createVictoriaMetricsClient({ baseUrl: 'http://metrics.lan:8428', allowHttpHost: () => true, auth: { bearerToken: TOKEN } })).toThrow(/must use https/);
    expect(() => createVictoriaLogsClient({ baseUrl: 'https://u:p@logs.example.invalid' })).toThrow(VictoriaError);
    expect(() => createVictoriaLogsClient({ baseUrl: LOGS, auth: { username: 'a:b', password: PASSWORD } })).toThrow(/malformed/);
    expect(() => createVictoriaLogsClient({ baseUrl: LOGS, auth: { bearerToken: '' } })).toThrow(/malformed/);
  });
  it('keeps a path prefix, for a cluster or a proxy', async () => {
    const { fetch, calls } = stub(200, vector);
    await createVictoriaMetricsClient({ baseUrl: `${METRICS}/select/0/prometheus/`, fetch }).instant('up');
    expect(calls[0]!.url).toBe(`${METRICS}/select/0/prometheus/api/v1/query`);
  });
});

describe('transport', () => {
  it('POSTs the query as a form, never in the URL', async () => {
    const { fetch, calls } = stub(200, vector);
    await createVictoriaMetricsClient({ baseUrl: METRICS, fetch }).instant('up{job="node"}', { time: new Date(1_793_599_069_500) });
    const call = calls[0]!;
    expect(call.url).toBe(`${METRICS}/api/v1/query`);
    expect(call.init.method).toBe('POST');
    expect(call.init.redirect).toBe('error');
    expect(call.init.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(call.form)).toEqual({ query: 'up{job="node"}', time: '1793599069.5' });
  });
  it('sends credentials only in the authorization header', async () => {
    const bearer = stub(200, vector);
    await createVictoriaMetricsClient({ baseUrl: METRICS, fetch: bearer.fetch, auth: { bearerToken: TOKEN } }).instant('up');
    expect(bearer.calls[0]!.init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    const basic = stub(200, '');
    await createVictoriaLogsClient({ baseUrl: LOGS, fetch: basic.fetch, auth: { username: 'reader', password: PASSWORD } }).query('*');
    expect(basic.calls[0]!.init.headers['authorization']).toBe(`Basic ${btoa(`reader:${PASSWORD}`)}`);
    for (const call of [...bearer.calls, ...basic.calls]) expect(`${call.url}${call.init.body}`).not.toMatch(/synthetic/);
  });
  it('redacts a credential the store echoes', async () => {
    const { fetch } = stub(401, `bad token ${TOKEN}`);
    const error = await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch, auth: { bearerToken: TOKEN } }).instant('up'));
    expect(error).toMatchObject({ kind: 'unauthorized', status: 401, code: null });
    expect(error.message).toContain('[redacted]');
  });
  it('maps a refused connection and a timeout', async () => {
    const refused = createVictoriaMetricsClient({
      baseUrl: METRICS,
      fetch: async () => {
        throw Object.assign(new TypeError(`fetch failed ${METRICS}`), { cause: { code: 'ECONNREFUSED' } });
      }
    });
    const error = await caught(refused.instant('up'));
    expect(error).toMatchObject({ kind: 'unavailable', provider: 'VictoriaMetrics' });
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.message).not.toContain('example');

    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    expect((await caught(createVictoriaMetricsClient({ baseUrl: METRICS, timeoutMs: 20, fetch: hanging }).instant('up'))).kind).toBe('timeout');
  });
  it('times out a body that stalls after the headers', async () => {
    const stalled: FetchLike = async (_url, init) =>
      new Response(new ReadableStream({ start: (controller) => init.signal.addEventListener('abort', () => controller.error(init.signal.reason)) }));
    expect((await caught(createVictoriaLogsClient({ baseUrl: LOGS, timeoutMs: 20, fetch: stalled }).query('*'))).kind).toBe('timeout');
  });
  it('honours an AbortSignal', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetch } = stub(200, vector);
    expect((await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch }).instant('up', { signal: controller.signal }))).kind).toBe('aborted');
  });
  it('fails on an oversized answer, and keeps the status of an oversized refusal', async () => {
    const big = { 'content-length': String(64 * 1024 * 1024) };
    expect((await caught(createVictoriaLogsClient({ baseUrl: LOGS, fetch: stub(200, '{}', big).fetch }).query('*'))).message).toMatch(/too large/);
    expect(await caught(createVictoriaLogsClient({ baseUrl: LOGS, fetch: stub(422, '{}', big).fetch }).query('*'))).toMatchObject({
      kind: 'invalid_request',
      code: 'bad_query',
      status: 422
    });
  });
});

describe('metrics', () => {
  it('reads an instant vector', async () => {
    const samples = await createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, vector).fetch }).instant('up');
    expect(samples).toHaveLength(3);
    expect(samples[0]).toEqual({ labels: { __name__: 'up', host: 'host-a', job: 'node' }, time: 1_793_599_069, value: 1 });
  });
  it('reads a scalar, and drops a non-finite one', async () => {
    const scalar = (value: string) => JSON.stringify({ status: 'success', data: { resultType: 'scalar', result: [1_793_599_069, value] } });
    expect(await createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, scalar('18')).fetch }).instant('scalar(x)')).toEqual([
      { labels: {}, time: 1_793_599_069, value: 18 }
    ]);
    expect(await createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, scalar('NaN')).fetch }).instant('x')).toEqual([]);
  });
  it('reads a range matrix without non-finite points', async () => {
    const { fetch, calls } = stub(200, matrix);
    const end = new Date('2026-11-02T06:00:00.900Z');
    const series = await createVictoriaMetricsClient({ baseUrl: METRICS, fetch }).range('rate(x[5m])', { start: new Date(end.getTime() - 3_600_000), end, stepSeconds: 600.4 });
    expect(calls[0]!.url).toBe(`${METRICS}/api/v1/query_range`);
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ query: 'rate(x[5m])', start: '1793595600', end: '1793599200', step: '600s' });
    expect(series).toEqual([
      { labels: { host: 'host-a' }, points: [[1_793_595_469, 5.32], [1_793_597_269, 5.1]] },
      { labels: { host: 'host-b' }, points: [] }
    ]);
  });
  it('checks its input before any request', async () => {
    const { fetch, calls } = stub(200, matrix);
    const client = createVictoriaMetricsClient({ baseUrl: METRICS, fetch });
    expect((await caught(client.range('x', { start: new Date('nope'), end: new Date(), stepSeconds: 60 }))).kind).toBe('invalid_input');
    expect((await caught(client.range('x', { start: new Date(), end: new Date(), stepSeconds: 0 }))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });
  it('reports a bad query, at 422 or inside a 200', async () => {
    const body = JSON.stringify({ status: 'error', errorType: 'bad_data', error: 'unexpected token in rate(foo[' });
    const refused = await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(422, body).fetch }).instant('rate(foo['));
    expect(refused).toMatchObject({ kind: 'invalid_request', code: 'bad_query', providerCode: 'bad_data', retryable: false });
    expect(refused.message).toContain('unexpected token');
    const inline = await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, body).fetch }).instant('x'));
    expect(inline).toMatchObject({ kind: 'invalid_request', code: 'bad_query', providerCode: 'bad_data' });
  });
  it('rejects an unexpected answer', async () => {
    for (const body of ['<html>proxy login</html>', '{"status":"success"}', JSON.stringify({ status: 'success', data: { resultType: 'string', result: [1, 'x'] } })]) {
      expect((await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, body).fetch }).instant('x'))).kind).toBe('invalid_response');
    }
    expect((await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(200, vector).fetch }).range('x', { start: new Date(0), end: new Date(), stepSeconds: 1 }))).kind).toBe('invalid_response');
  });
  it('maps server failures', async () => {
    expect((await caught(createVictoriaMetricsClient({ baseUrl: METRICS, fetch: stub(503, 'busy').fetch }).instant('x'))).kind).toBe('unavailable');
  });
});

describe('logs', () => {
  it('reads NDJSON records as flat strings', async () => {
    const { fetch, calls } = stub(200, ndjson);
    const start = new Date('2026-11-01T00:00:00Z');
    const records = await createVictoriaLogsClient({ baseUrl: LOGS, fetch }).query('_time:1h error', { start, limit: 50 });
    expect(calls[0]!.url).toBe(`${LOGS}/select/logsql/query`);
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ query: '_time:1h error', limit: '50', start: start.toISOString() });
    expect(records).toHaveLength(2);
    expect(records[1]).toEqual({ _msg: 'link down', _time: '2026-11-02T05:01:16Z', hostname: 'host-b', priority: '6', ok: 'true' });
  });
  it('skips and reports lines that are not objects', async () => {
    const skipped: unknown[] = [];
    expect(parseNdjson('{"a":"1"}\n[1]\n{"b":', (info) => skipped.push(info))).toEqual([{ a: '1' }]);
    expect(skipped).toEqual([{ line: 2 }, { line: 3 }]);
    const reported: unknown[] = [];
    await createVictoriaLogsClient({ baseUrl: LOGS, fetch: stub(200, 'oops\n{}').fetch, onSkipped: (info) => reported.push(info) }).query('*');
    expect(reported).toEqual([{ operation: 'logs.query', line: 1 }]);
  });
  it('reads hits, with repeated field parameters', async () => {
    const body = JSON.stringify({
      hits: [
        { fields: { host: 'host-a' }, timestamps: ['2026-11-02T02:00:00Z', '2026-11-02T03:00:00Z'], values: [1, 5], total: 6 },
        { timestamps: ['2026-11-02T02:00:00Z'], values: [3] }
      ]
    });
    const { fetch, calls } = stub(200, body);
    const hits = await createVictoriaLogsClient({ baseUrl: LOGS, fetch }).hits('error', {
      start: new Date('2026-11-02T02:00:00Z'),
      end: new Date('2026-11-02T06:00:00Z'),
      stepSeconds: 3600,
      fields: ['host', 'level']
    });
    expect(calls[0]!.form.getAll('field')).toEqual(['host', 'level']);
    expect(calls[0]!.form.get('step')).toBe('3600s');
    expect(hits).toEqual([
      { fields: { host: 'host-a' }, timestamps: ['2026-11-02T02:00:00Z', '2026-11-02T03:00:00Z'], values: [1, 5], total: 6 },
      { fields: {}, timestamps: ['2026-11-02T02:00:00Z'], values: [3], total: 3 }
    ]);
  });
  it('reads field values', async () => {
    const { fetch, calls } = stub(200, JSON.stringify({ values: [{ value: 'web', hits: 883 }, { value: '', hits: 441 }] }));
    expect(await createVictoriaLogsClient({ baseUrl: LOGS, fetch }).fieldValues('*', { field: 'container', limit: 5 })).toEqual([
      { value: 'web', hits: 883 },
      { value: '', hits: 441 }
    ]);
    expect(calls[0]!.url).toBe(`${LOGS}/select/logsql/field_values`);
    expect(Object.fromEntries(calls[0]!.form)).toEqual({ query: '*', field: 'container', limit: '5' });
  });
  it('reports a LogsQL syntax error from its plain text', async () => {
    const error = await caught(createVictoriaLogsClient({ baseUrl: LOGS, fetch: stub(400, 'cannot parse `query` arg [bogus:(]: unexpected end of query').fetch }).query('bogus:('));
    expect(error).toMatchObject({ kind: 'invalid_request', code: 'bad_query', provider: 'VictoriaLogs' });
    expect(error.message).toContain('unexpected end of query');
  });
  it('checks its input and rejects unexpected JSON', async () => {
    const { fetch, calls } = stub(200, '{}');
    const client = createVictoriaLogsClient({ baseUrl: LOGS, fetch });
    expect((await caught(client.query('*', { limit: 0 }))).kind).toBe('invalid_input');
    expect((await caught(client.fieldValues('*', { field: '' }))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
    expect((await caught(client.fieldValues('*', { field: 'x' }))).kind).toBe('invalid_response');
    expect((await caught(client.hits('*', { start: new Date(0), end: new Date(), stepSeconds: 60 }))).kind).toBe('invalid_response');
  });
});

describe('quoting', () => {
  it('quotes PromQL', () => {
    expect(promString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
    expect(promRegexLiteral('a.b')).toBe('"a\\\\.b"');
  });
  it('quotes LogsQL', () => {
    expect(logsqlString('he said "hi"')).toBe('"he said \\"hi\\""');
    expect(logsqlRegexLiteral('x.y')).toBe('"x\\\\.y"');
  });
  it('reads error text', () => {
    expect(readVictoriaErrorText('{"error":"e","errorType":"t"}')).toEqual({ message: 'e', errorType: 't' });
    expect(readVictoriaErrorText(' plain ')).toEqual({ message: 'plain', errorType: null });
  });
});
