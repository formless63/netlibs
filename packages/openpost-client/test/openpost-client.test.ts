import { createRateBudget, isPrivateHost, type RawFetchInit, type RawFetchLike } from '@formless63/provider-http';
import { describe, expect, it } from 'bun:test';

import {
  createOpenPostClient,
  OpenPostError,
  type OpenPostClientOptions,
  type OpenPostUploadSession
} from '../src/index.ts';

const TOKEN = 'synthetic-token-0001';
const BASE = 'https://openpost.example.com';
const API = `${BASE}/api/v1`;
const STORAGE = 'https://uploads.example.net/bucket/object-0001?signature=synthetic-signature-0001';
const CONTENT = 'synthetic post content 0001';
const WORKSPACE = 'ws-0001';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> };
type Call = { url: string; init: RawFetchInit };

function setup(replies: Array<Reply | Error>, extra: Partial<OpenPostClientOptions> = {}) {
  const calls: Call[] = [];
  const fetch: RawFetchLike = async (url, init) => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) throw new Error('unexpected request');
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    return new Response(status === 204 ? null : (reply.text ?? JSON.stringify(reply.body ?? {})), {
      status,
      ...(reply.headers ? { headers: reply.headers } : {})
    });
  };
  const client = createOpenPostClient({ baseUrl: BASE, token: TOKEN, fetch, ...extra });
  return { client, calls, sent: (i = 0) => JSON.parse(calls[i]!.init.body as string) as Record<string, unknown> };
}

async function caught(promise: Promise<unknown>): Promise<OpenPostError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(OpenPostError);
  const text = `${JSON.stringify(error)}${String((error as Error).stack)}${String((error as Error).cause)}`;
  for (const secret of [TOKEN, 'synthetic-signature-0001', CONTENT]) expect(text).not.toContain(secret);
  return error as OpenPostError;
}

const session = (url = STORAGE): OpenPostUploadSession => ({
  mediaId: 'media-0001',
  deduped: false,
  upload: { method: 'PUT', url, headers: { 'Content-Type': 'image/png' }, expiresAt: null }
});

const media = { id: 'media-0001', mime_type: 'image/png', size: 4, url: '/media/media-0001', alt_text: '' };

const publication = (over: Record<string, unknown> = {}) => ({
  id: 'pub-0001',
  workspace_id: WORKSPACE,
  revision: 3,
  status: 'draft',
  title: 'synthetic title',
  source_text: CONTENT,
  renditions: [
    {
      id: 'ren-0001',
      social_account_id: 'acc-0001',
      platform: 'bluesky',
      status: 'failed',
      external_url: '',
      error_code: 'synthetic_failure',
      error_retryable: false
    }
  ],
  media: null,
  ...over
});

describe('configuration', () => {
  it('requires https and a usable token', () => {
    const make = (extra: Partial<OpenPostClientOptions>) => () =>
      createOpenPostClient({ baseUrl: BASE, token: TOKEN, ...extra });
    expect(make({ baseUrl: 'http://openpost.example.com' })).toThrow(/must use https/);
    expect(make({ baseUrl: 'http://127.0.0.1:8080', allowLoopbackHttp: true })).not.toThrow();
    expect(make({ baseUrl: 'http://openpost.internal', allowHttpHost: isPrivateHost })).not.toThrow();
    for (const extra of [
      { token: '' },
      { token: `${TOKEN}\r\nx: y` },
      { baseUrl: `https://user:${TOKEN}@openpost.example.com` },
      { baseUrl: `${BASE}?key=${TOKEN}` }
    ]) {
      expect(make(extra)).toThrow(OpenPostError);
      expect(make(extra)).not.toThrow(TOKEN);
    }
  });

  it('keeps a path prefix and accepts a base URL that already ends in /api/v1', async () => {
    for (const baseUrl of [`${BASE}/post/`, `${BASE}/post/api/v1`]) {
      const { client, calls } = setup([{ body: { status: 'ok' } }], { baseUrl });
      expect(await client.health()).toEqual({ status: 'ok' });
      expect(calls[0]!.url).toBe(`${BASE}/post/api/v1/health`);
    }
  });
});

describe('reads', () => {
  it('lists accounts with normalized fields', async () => {
    const { client, calls } = setup([
      {
        body: [
          {
            id: 'acc-0001',
            slug: 'main',
            platform: 'bluesky',
            account_id: 'platform-0001',
            account_username: 'synthetic',
            account_avatar_url: '',
            instance_url: '',
            is_active: true
          }
        ]
      },
      { body: null, text: 'null' }
    ]);
    const [account] = await client.listAccounts(WORKSPACE);
    expect(account).toMatchObject({ id: 'acc-0001', externalAccountId: 'platform-0001', avatarUrl: null, active: true });
    expect(account!.messagingOnly).toBeNull();
    expect(calls[0]!.url).toBe(`${API}/accounts?workspace_id=${WORKSPACE}`);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.init.redirect).toBe('error');
    expect(calls[0]!.init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(await client.listAccounts(WORKSPACE)).toEqual([]);
  });

  it('gets a publication', async () => {
    const { client, calls } = setup([{ body: publication() }]);
    const result = await client.getPublication('pub/0001');
    expect(calls[0]!.url).toBe(`${API}/publications/pub%2F0001`);
    expect(result).toMatchObject({ id: 'pub-0001', revision: 3, scheduledAt: null, media: [] });
    expect(result.renditions[0]).toMatchObject({
      externalUrl: null,
      error: { code: 'synthetic_failure', message: null, retryable: false }
    });
  });

  it('refuses an id that would change the path, and unexpected shapes', async () => {
    const { client, calls } = setup([{ body: { id: 'pub-0001', source_text: CONTENT } }, { text: CONTENT }]);
    expect((await caught(client.getPublication('..'))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(0);
    expect((await caught(client.getPublication('pub-0001'))).kind).toBe('invalid_response');
    expect((await caught(client.getPublication('pub-0001'))).kind).toBe('invalid_response');
  });
});

describe('media', () => {
  it('creates a session with an idempotency key', async () => {
    const { client, calls, sent } = setup([
      {
        body: {
          media_id: 'media-0001',
          deduped: false,
          complete_url: '/api/v1/media/upload-session/media-0001/complete',
          upload: { mode: 'single', method: 'PUT', url: STORAGE, headers: {}, expires_at: '', object_key: 'object-0001' }
        }
      }
    ]);
    const created = await client.createUploadSession({ workspaceId: WORKSPACE, filename: 'a.png', size: 4 });
    expect(created).toEqual({
      mediaId: 'media-0001',
      deduped: false,
      upload: { method: 'PUT', url: STORAGE, headers: {}, expiresAt: null }
    });
    expect(sent()).toEqual({ workspace_id: WORKSPACE, filename: 'a.png', size: 4 });
    expect(calls[0]!.init.headers['idempotency-key']).toMatch(UUID);
  });

  it('returns no upload target for a file the workspace already has', async () => {
    const blank = { mode: '', method: '', url: '', headers: null, expires_at: '', object_key: '' };
    const { client, calls } = setup([{ body: { media_id: 'media-0001', deduped: true, upload: blank } }]);
    const found = await client.createUploadSession({ workspaceId: WORKSPACE, filename: 'a.png', size: 4 });
    expect(found).toEqual({ mediaId: 'media-0001', deduped: true, upload: null });
    expect((await caught(client.uploadMedia(found, new Uint8Array(4)))).kind).toBe('invalid_input');
    expect(calls).toHaveLength(1);
  });

  it('sends external storage the returned headers and nothing of ours', async () => {
    const { client, calls } = setup([{}]);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await client.uploadMedia(session(), bytes);
    expect(calls[0]!.url).toBe(STORAGE);
    expect(calls[0]!.init.method).toBe('PUT');
    expect(calls[0]!.init.body).toBe(bytes);
    expect(calls[0]!.init.headers).toEqual({ 'content-type': 'image/png' });
  });

  it('sends a server path with the token', async () => {
    const { client, calls } = setup([{ status: 204 }]);
    await client.uploadMedia(session('/api/v1/media/upload-session/media-0001/content'), new Blob(['data']));
    expect(calls[0]!.url).toBe(`${API}/media/upload-session/media-0001/content`);
    expect(calls[0]!.init.headers['authorization']).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.init.headers['idempotency-key']).toMatch(UUID);
  });

  it('refuses unsafe upload targets before sending anything', async () => {
    const { client, calls } = setup([]);
    const bytes = new Uint8Array(1);
    for (const url of [
      'http://uploads.example.net/object',
      'https://192.168.0.1/object',
      '//uploads.example.net/object',
      'object',
      `https://uploads.example.net/object?t=${TOKEN}`
    ]) {
      await caught(client.uploadMedia(session(url), bytes));
    }
    expect(calls).toHaveLength(0);
  });

  it('reports a storage failure without its address or body, and does not retry', async () => {
    const { client, calls } = setup([{ status: 403, text: `<Error>${STORAGE} ${CONTENT}</Error>` }, new Error(STORAGE)]);
    const refused = await caught(client.uploadMedia(session(), new Uint8Array(1)));
    expect(refused).toMatchObject({ kind: 'forbidden', status: 403, detail: {} });
    const dropped = await caught(client.uploadMedia(session(), new Uint8Array(1)));
    expect(dropped.kind).toBe('unavailable');
    expect(calls).toHaveLength(2);
  });

  it('answers ready or pending from one completion request', async () => {
    const { client, calls, sent } = setup([
      { status: 202, body: media, headers: { 'retry-after': '2' } },
      { status: 202, body: media },
      { body: media }
    ]);
    const complete = () => client.completeUpload('media-0001', { workspaceId: WORKSPACE });
    expect(await complete()).toEqual({ state: 'pending', mediaId: 'media-0001', retryAfterMs: 2000 });
    expect(await complete()).toEqual({ state: 'pending', mediaId: 'media-0001', retryAfterMs: null });
    expect(await complete()).toMatchObject({ state: 'ready', media: { id: 'media-0001', altText: null } });
    expect(sent()).toEqual({ workspace_id: WORKSPACE, accept_pending: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toBe(`${API}/media/upload-session/media-0001/complete`);
    expect(calls[0]!.init.headers['idempotency-key']).toMatch(UUID);
  });

  it('waits for media only as long as the caller allows', async () => {
    const pending = (seconds: string) => ({ status: 202, body: media, headers: { 'retry-after': seconds } });
    const ready = setup([pending('0'), { body: media }]);
    const wait = { workspaceId: WORKSPACE, deadline: Date.now() + 10_000 };
    expect(await ready.client.waitForMedia('media-0001', wait)).toMatchObject({ id: 'media-0001' });
    expect(ready.calls).toHaveLength(2);

    const slow = setup([pending('60')]);
    const late = await caught(
      slow.client.waitForMedia('media-0001', { workspaceId: WORKSPACE, deadline: new Date(Date.now() + 5_000) })
    );
    expect(late).toMatchObject({ kind: 'timeout', code: 'media_pending', retryAfterMs: 60_000 });
    expect(slow.calls).toHaveLength(1);

    const past = setup([]);
    expect((await caught(past.client.waitForMedia('media-0001', { workspaceId: WORKSPACE, deadline: 0 }))).code).toBe(
      'media_pending'
    );
  });

  it('ends a wait on the deadline or the signal', async () => {
    const hang: RawFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason as Error));
      });
    const { client } = setup([], { fetch: hang });
    const cut = await caught(client.waitForMedia('media-0001', { workspaceId: WORKSPACE, deadline: Date.now() + 50 }));
    expect(cut).toMatchObject({ kind: 'timeout', code: 'media_pending' });

    const sleeping = setup([{ status: 202, body: media, headers: { 'retry-after': '30' } }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const aborted = await caught(
      sleeping.client.waitForMedia('media-0001', {
        workspaceId: WORKSPACE,
        deadline: Date.now() + 60_000,
        signal: controller.signal
      })
    );
    expect(aborted.kind).toBe('aborted');
  });
});

describe('publications', () => {
  it('creates a draft with OpenPost field names and the caller key', async () => {
    const { client, calls, sent } = setup([{ body: publication() }]);
    await client.createPublication(
      {
        workspaceId: WORKSPACE,
        title: 'synthetic title',
        contentProfile: 'image_post',
        sourceText: CONTENT,
        socialAccountIds: ['acc-0001'],
        media: [{ mediaId: 'media-0001', altText: 'synthetic alt' }],
        renditions: [{ socialAccountId: 'acc-0001', body: CONTENT, outputProfile: 'bluesky.post' }],
        scheduledAt: new Date('2027-01-01T12:00:00Z')
      },
      { idempotencyKey: 'synthetic-key-0001' }
    );
    expect(calls[0]!.url).toBe(`${API}/publications`);
    expect(calls[0]!.init.headers['idempotency-key']).toBe('synthetic-key-0001');
    expect(sent()).toEqual({
      workspace_id: WORKSPACE,
      title: 'synthetic title',
      content_profile: 'image_post',
      source_text: CONTENT,
      social_account_ids: ['acc-0001'],
      media: [{ media_id: 'media-0001', alt_text: 'synthetic alt' }],
      renditions: [{ social_account_id: 'acc-0001', body: CONTENT, output_profile: 'bluesky.post' }],
      scheduled_at: '2027-01-01T12:00:00.000Z'
    });
  });

  it('refuses bad input before sending, naming the field only', async () => {
    const { client, calls } = setup([]);
    const base = { workspaceId: WORKSPACE, title: 't', contentProfile: 'short_text', sourceText: CONTENT };
    for (const input of [
      { ...base, scheduledAt: CONTENT },
      { ...base, metadata: { big: 1n } },
      { ...base, [CONTENT]: true }
    ]) {
      expect((await caught(client.createPublication(input))).kind).toBe('invalid_input');
    }
    await caught(client.createPublication(base, { idempotencyKey: 'two words' }));
    await caught(client.schedulePublication('pub-0001', 0));
    expect(calls).toHaveLength(0);
  });

  it('validates, schedules and publishes', async () => {
    const accepted = {
      message: 'queued',
      job_id: 'job-0001',
      revision: 4,
      renditions: [
        { id: 'ren-0001', social_account_id: 'acc-0001', target_key: 'acc-0001', platform: 'bluesky', status: 'queued' }
      ]
    };
    const { client, calls, sent } = setup([
      {
        body: {
          valid: false,
          issues: [{ severity: 'error', code: 'too_long', message: '', fallback_message: 'Too long' }]
        }
      },
      { body: accepted },
      { body: { message: 'queued' } }
    ]);
    const validation = await client.validatePublication('pub-0001');
    expect(validation).toMatchObject({ valid: false, issues: [{ code: 'too_long', message: 'Too long', field: null }] });
    const scheduled = await client.schedulePublication('pub-0001', 3);
    expect(scheduled).toMatchObject({ jobId: 'job-0001', revision: 4, publicationId: null });
    expect(scheduled.renditions[0]!.delivery).toBeNull();
    expect((await client.publishPublicationNow('pub-0001', 4)).renditions).toEqual([]);
    expect(calls.map((call) => call.url.slice(API.length))).toEqual([
      '/publications/pub-0001/validate',
      '/publications/pub-0001/schedule',
      '/publications/pub-0001/publish-now'
    ]);
    expect(sent(1)).toEqual({ expected_revision: 3 });
    expect(sent(2)).toEqual({ expected_revision: 4 });
    const keys = calls.map((call) => call.init.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(3);
  });

  it('maps refusals to codes, keeping no server prose', async () => {
    const cases = [
      [409, 'draft_revision_conflict', 'revision_conflict'],
      [409, 'revision_conflict', 'revision_conflict'],
      [409, 'invalid_lifecycle_state', 'invalid_lifecycle_state'],
      [409, 'provider_readiness', 'provider_readiness'],
      [400, 'invalid_input', 'validation_failed'],
      [422, 'validation_failed', 'validation_failed'],
      [403, 'workspace_outside_token_scope', 'workspace_access_denied'],
      [403, 'workspace_role_required', 'workspace_role_required'],
      [409, 'conflict', null]
    ] as const;
    for (const [status, providerCode, code] of cases) {
      const { client, calls } = setup([
        {
          status,
          body: { code: providerCode, detail: `${CONTENT} ${TOKEN}`, errors: [{ value: CONTENT }] },
          headers: { 'x-request-id': 'req-0001' }
        }
      ]);
      const error = await caught(client.schedulePublication('pub-0001', 3, { idempotencyKey: 'synthetic-key-0001' }));
      expect(error).toMatchObject({ status, providerCode, code, detail: { requestId: 'req-0001' } });
      expect(calls).toHaveLength(1);
    }
  });

  it('drops a problem code or request id that is not a plain identifier', async () => {
    const { client } = setup([
      { status: 500, body: { code: CONTENT }, headers: { 'x-request-id': TOKEN } },
      { status: 429, text: CONTENT, headers: { 'retry-after': '7' } }
    ]);
    expect(await caught(client.health())).toMatchObject({ kind: 'unavailable', providerCode: null, detail: {} });
    expect(await caught(client.health())).toMatchObject({ kind: 'rate_limited', retryAfterMs: 7000, code: null });
  });

  it('puts a generated key on the error, so that an unknown outcome can be repeated safely', async () => {
    const { client, calls } = setup([new Error(`${TOKEN} ${CONTENT}`)]);
    const error = await caught(client.publishPublicationNow('pub-0001', 3));
    expect(error.kind).toBe('unavailable');
    expect(error.detail['idempotencyKey']).toBe(calls[0]!.init.headers['idempotency-key']);
    expect(calls).toHaveLength(1);
  });

  it('honours the signal and the rate budget', async () => {
    const budget = createRateBudget({ provider: 'OpenPost', capacity: 1, refillPerSecond: 0.001, maxWaitMs: 0 });
    const { client, calls } = setup([{ body: { status: 'ok' } }], { rateBudget: budget });
    await client.health();
    expect((await caught(client.health())).kind).toBe('rate_limited');
    const aborted = setup([]);
    const signal = AbortSignal.abort();
    expect((await caught(aborted.client.getPublication('pub-0001', { signal }))).kind).toBe('aborted');
    expect(calls).toHaveLength(1);
    expect(aborted.calls).toHaveLength(0);
  });
});
