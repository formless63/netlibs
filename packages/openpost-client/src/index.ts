import {
  assertHeaderSafe,
  createHttpClient,
  kindFromStatus,
  ProviderError,
  sleep,
  type HttpClient,
  type HttpRequest,
  type HttpResult,
  type RateBudget,
  type RawFetchLike,
  type RequestBody
} from '@formless63/provider-http';
import { z } from 'zod';

import { codeFor, OpenPostError } from './errors.ts';
import { id, publicationInputSchema, uploadInputSchema, type OpenPostPublicationInput, type OpenPostUploadInput } from './input.ts';
import {
  accountsSchema,
  commandSchema,
  healthSchema,
  mediaSchema,
  publicationSchema,
  uploadSessionSchema,
  validationSchema,
  type OpenPostAccount,
  type OpenPostCommandResult,
  type OpenPostMedia,
  type OpenPostPublication,
  type OpenPostValidation
} from './model.ts';

export { OpenPostError, type OpenPostErrorCode } from './errors.ts';
export type { OpenPostMediaRef, OpenPostPublicationInput, OpenPostRenditionInput, OpenPostUploadInput } from './input.ts';
export type {
  OpenPostAccount,
  OpenPostAttachedMedia,
  OpenPostCommandRendition,
  OpenPostCommandResult,
  OpenPostDelivery,
  OpenPostMedia,
  OpenPostPublication,
  OpenPostRendition,
  OpenPostRenditionError,
  OpenPostValidation,
  OpenPostValidationIssue
} from './model.ts';

export interface OpenPostClientOptions {
  /** The site's address, e.g. `https://openpost.example.com`. `/api/v1` is added. */
  baseUrl: string;
  /** API token, sent only to `baseUrl`'s origin, as `Authorization: Bearer`. */
  token: string;
  fetch?: RawFetchLike;
  /** Default 30 000. */
  timeoutMs?: number;
  /** For `uploadMedia`, which sends the whole file in one request. Default 600 000. */
  uploadTimeoutMs?: number;
  maxResponseBytes?: number;
  /** No local limit unless one is given. Uploads take from it too. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /**
   * Permit `http:` to these hosts, e.g. `isPrivateHost` from `provider-http` for a LAN server. The
   * token and the content would then cross the network unencrypted.
   */
  allowHttpHost?: (hostname: string) => boolean;
}

export interface OpenPostReadOptions {
  signal?: AbortSignal;
}

export interface OpenPostWriteOptions {
  signal?: AbortSignal;
  /**
   * 1 to 200 visible ASCII characters. Repeat a write with the same key and the same input and
   * OpenPost does not apply it twice. Generated when absent.
   */
  idempotencyKey?: string;
}

/** Where to send the bytes. `url` can be a signed, short-lived credential: do not log it. */
export interface OpenPostUploadTarget {
  method: 'PUT';
  /** A path on the OpenPost server, or an absolute URL of external storage. */
  url: string;
  headers: Record<string, string>;
  expiresAt: string | null;
}

export interface OpenPostUploadSession {
  mediaId: string;
  /** The workspace already has this file: use `mediaId` and skip the upload and completion. */
  deduped: boolean;
  /** Null when `deduped`: there is nothing to send. */
  upload: OpenPostUploadTarget | null;
}

export type OpenPostCompletion =
  | { state: 'ready'; media: OpenPostMedia }
  /** Still verifying: call `completeUpload` again after `retryAfterMs`. */
  | { state: 'pending'; mediaId: string; retryAfterMs: number | null };

export interface OpenPostWaitOptions {
  workspaceId: string;
  /** A `Date` or epoch milliseconds. No request or wait goes past it. */
  deadline: Date | number;
  signal?: AbortSignal;
}

export interface OpenPostClient {
  /** `GET /health`. */
  health(options?: OpenPostReadOptions): Promise<{ status: string }>;
  /** Every connected account of a workspace; the API does not page this list. */
  listAccounts(workspaceId: string, options?: OpenPostReadOptions): Promise<OpenPostAccount[]>;
  /** Write. Reserves media and says where to send its bytes. */
  createUploadSession(input: OpenPostUploadInput, options?: OpenPostWriteOptions): Promise<OpenPostUploadSession>;
  /** Write. One `PUT` of the whole file to the session's target. */
  uploadMedia(
    session: OpenPostUploadSession,
    bytes: Exclude<RequestBody, string>,
    options?: OpenPostWriteOptions
  ): Promise<void>;
  /** Write. One completion request; a large file may answer `pending`. */
  completeUpload(mediaId: string, options: OpenPostWriteOptions & { workspaceId: string }): Promise<OpenPostCompletion>;
  /** Write. Repeats `completeUpload`, waiting as the server asks, until ready or the deadline. */
  waitForMedia(mediaId: string, options: OpenPostWaitOptions): Promise<OpenPostMedia>;
  /** Write. Creates a draft. Nothing is published. */
  createPublication(input: OpenPostPublicationInput, options?: OpenPostWriteOptions): Promise<OpenPostPublication>;
  /** Checks a saved publication. Invalid is an answer (`valid: false`), not an error. */
  validatePublication(publicationId: string, options?: OpenPostWriteOptions): Promise<OpenPostValidation>;
  /** Write. Queues the publication for its `scheduledAt`. */
  schedulePublication(
    publicationId: string,
    expectedRevision: number,
    options?: OpenPostWriteOptions
  ): Promise<OpenPostCommandResult>;
  /** Write. Publishes to every destination now. */
  publishPublicationNow(
    publicationId: string,
    expectedRevision: number,
    options?: OpenPostWriteOptions
  ): Promise<OpenPostCommandResult>;
  getPublication(publicationId: string, options?: OpenPostReadOptions): Promise<OpenPostPublication>;
}

const API = '/api/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 600_000;
/** Wait between completion calls when the server does not say, and the shortest wait in any case. */
const DEFAULT_PENDING_MS = 5_000;
const MIN_PENDING_MS = 1_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const problemSchema = z.object({ code: z.string().regex(/^[a-z0-9_]{1,64}$/) });

function invalid(message: string, operation: string): OpenPostError {
  return new OpenPostError({ kind: 'invalid_input', message, operation });
}

/** Parses caller input, naming the bad field and never its value. */
function checked<T extends z.ZodType>(schema: T, value: unknown, operation: string, what: string): z.output<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const field = parsed.error.issues[0]?.path[0];
  throw invalid(
    typeof field === 'string' ? `the OpenPost ${what} field ${field} is not valid` : `the OpenPost ${what} is not valid`,
    operation
  );
}

const signalOf = (signal: AbortSignal | undefined): { signal?: AbortSignal } => (signal ? { signal } : {});

/**
 * A client for one OpenPost server. Every call is one request (`waitForMedia` aside), writes are
 * never retried, and nothing is stored.
 */
export function createOpenPostClient(options: OpenPostClientOptions): OpenPostClient {
  let http: HttpClient;
  let uploads: HttpClient;
  let token: string;
  try {
    token = assertHeaderSafe('OpenPost', 'API token', options.token);
    if (!/^[\x21-\x7e]+$/.test(token)) {
      throw new OpenPostError({ kind: 'invalid_input', message: 'the OpenPost API token is missing or malformed' });
    }
    const client = (timeoutMs: number): HttpClient =>
      createHttpClient({
        provider: 'OpenPost',
        baseUrl: options.baseUrl.replace(/\/+$/, '').replace(/\/api\/v1$/, ''),
        allowLoopbackHttp: options.allowLoopbackHttp ?? false,
        ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
        // provider-http never sends these with an absolute `url`, which is how uploads leave the origin.
        headers: { accept: 'application/json', authorization: `Bearer ${token}` },
        secrets: [token],
        timeoutMs,
        createError: (input) => new OpenPostError(input),
        ...(options.rateBudget ? { rateBudget: options.rateBudget } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
      });
    http = client(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    uploads = client(options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof OpenPostError)) {
      throw new OpenPostError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  /** The server's code and request id, when they are plain identifiers. Its prose is dropped. */
  function refusal(operation: string, result: HttpResult): OpenPostError {
    let providerCode: string | null = null;
    try {
      const problem = problemSchema.safeParse(JSON.parse(result.text));
      if (problem.success && http.safeText(problem.data.code) === problem.data.code) providerCode = problem.data.code;
    } catch {
      // Not problem+json: the status says enough.
    }
    const header = result.header('x-request-id');
    const requestId = header && /^[A-Za-z0-9._:-]{1,128}$/.test(header) && http.safeText(header) === header ? header : null;
    return new OpenPostError(
      {
        kind: kindFromStatus(result.status),
        message: `OpenPost refused ${operation} (HTTP ${result.status}${providerCode ? `, ${providerCode}` : ''})`,
        status: result.status,
        operation,
        providerCode,
        retryAfterMs: result.retryAfterMs,
        detail: requestId ? { requestId } : {}
      },
      codeFor(result.status, providerCode)
    );
  }

  async function send(request: HttpRequest): Promise<HttpResult> {
    const result = await http.request({ ...request, path: `${API}${request.path}` });
    if (result.status < 200 || result.status >= 300) throw refusal(request.operation, result);
    return result;
  }

  function parse<T extends z.ZodType>(schema: T, result: HttpResult, operation: string): z.output<T> {
    const parsed = schema.safeParse(result.json());
    if (!parsed.success) {
      throw new OpenPostError({
        kind: 'invalid_response',
        message: `OpenPost answered ${operation} with an unexpected shape`,
        status: result.status,
        operation
      });
    }
    return parsed.data;
  }

  /**
   * Gives a write its Idempotency-Key. A generated key is added to the error's detail, because
   * without it the caller cannot safely repeat a write whose outcome is unknown.
   */
  async function write<T>(
    operation: string,
    given: string | undefined,
    run: (headers: Record<string, string>) => Promise<T>
  ): Promise<T> {
    if (given !== undefined && !(typeof given === 'string' && /^[\x21-\x7e]{1,200}$/.test(given))) {
      throw invalid('an idempotency key is 1 to 200 visible ASCII characters', operation);
    }
    const key = given ?? crypto.randomUUID();
    try {
      return await run({ 'idempotency-key': key });
    } catch (error) {
      if (given !== undefined || !(error instanceof OpenPostError) || error.kind === 'invalid_input') throw error;
      throw new OpenPostError(
        {
          kind: error.kind,
          message: error.message,
          status: error.status,
          operation: error.operation,
          providerCode: error.providerCode,
          retryAfterMs: error.retryAfterMs,
          detail: { ...error.detail, idempotencyKey: key }
        },
        error.code
      );
    }
  }

  const segment = (value: string, operation: string): string =>
    encodeURIComponent(checked(id, value, operation, 'id'));

  async function completeUpload(
    mediaId: string,
    { workspaceId, signal, idempotencyKey }: OpenPostWriteOptions & { workspaceId: string }
  ): Promise<OpenPostCompletion> {
    const operation = 'media.complete';
    const path = `/media/upload-session/${segment(mediaId, operation)}/complete`;
    const workspace = checked(id, workspaceId, operation, 'workspace id');
    return write(operation, idempotencyKey, async (headers) => {
      const result = await send({
        operation,
        method: 'POST',
        path,
        headers,
        // Without `accept_pending` a large file holds the request open while the server reads it.
        json: { workspace_id: workspace, accept_pending: true },
        ...signalOf(signal)
      });
      return result.status === 202
        ? { state: 'pending', mediaId, retryAfterMs: result.retryAfterMs }
        : { state: 'ready', media: parse(mediaSchema, result, operation) };
    });
  }

  async function command(
    action: 'schedule' | 'publish-now',
    publicationId: string,
    expectedRevision: number,
    { signal, idempotencyKey }: OpenPostWriteOptions
  ): Promise<OpenPostCommandResult> {
    const operation = `publications.${action}`;
    const path = `/publications/${segment(publicationId, operation)}/${action}`;
    const revision = checked(z.int().min(1), expectedRevision, operation, 'expected revision');
    return write(operation, idempotencyKey, async (headers) =>
      parse(
        commandSchema,
        await send({
          operation,
          method: 'POST',
          path,
          headers,
          json: { expected_revision: revision },
          ...signalOf(signal)
        }),
        operation
      )
    );
  }

  return {
    async health({ signal } = {}) {
      const operation = 'health';
      return parse(healthSchema, await send({ operation, path: '/health', ...signalOf(signal) }), operation);
    },

    async listAccounts(workspaceId, { signal } = {}) {
      const operation = 'accounts.list';
      const workspace = checked(id, workspaceId, operation, 'workspace id');
      const result = await send({
        operation,
        path: '/accounts',
        query: { workspace_id: workspace },
        ...signalOf(signal)
      });
      return parse(accountsSchema, result, operation);
    },

    async createUploadSession(input, { signal, idempotencyKey } = {}) {
      const operation = 'media.upload-session';
      const json = checked(uploadInputSchema, input, operation, 'upload');
      return write(operation, idempotencyKey, async (headers) => {
        const result = await send({
          operation,
          method: 'POST',
          path: '/media/upload-session',
          headers,
          json,
          ...signalOf(signal)
        });
        const session = parse(uploadSessionSchema, result, operation);
        if (session.deduped) return { mediaId: session.media_id, deduped: true, upload: null };
        const { method, url, headers: signed, expires_at } = session.upload;
        return {
          mediaId: session.media_id,
          deduped: false,
          upload: { method, url, headers: signed, expiresAt: expires_at }
        };
      });
    },

    async uploadMedia(session, bytes, { signal, idempotencyKey } = {}) {
      const operation = 'media.upload';
      if (session.deduped || !session.upload) {
        throw invalid('the OpenPost upload session is deduplicated: there is nothing to send', operation);
      }
      const { url, method, headers } = session.upload;
      if (method !== 'PUT') throw invalid('the OpenPost upload method must be PUT', operation);
      // One leading slash: a path on the OpenPost server, which needs the token. Anything else is
      // external storage, which gets the returned headers and nothing of ours.
      const relative = url.startsWith('/') && !url.startsWith('//');
      // Refused here too, so that a server cannot make the client carry the token off its origin.
      if (!relative && [url, ...Object.values(headers)].some((value) => uploads.safeText(value, Infinity).includes('[redacted]'))) {
        throw new OpenPostError({
          kind: 'invalid_response',
          message: 'OpenPost returned an upload target that carries the API token',
          operation
        });
      }
      const put = async (keyHeader: Record<string, string>): Promise<void> => {
        const result = await uploads.request({
          operation,
          method,
          ...(relative ? { path: url, headers: { ...headers, ...keyHeader } } : { url, headers }),
          body: bytes,
          ...signalOf(signal)
        });
        // Storage error bodies can repeat the signed address, so only the status is reported.
        if (result.status < 200 || result.status >= 300) {
          throw new OpenPostError({
            kind: kindFromStatus(result.status),
            message: `OpenPost media upload failed (HTTP ${result.status})`,
            status: result.status,
            operation,
            retryAfterMs: result.retryAfterMs
          });
        }
      };
      // External storage gets no key: it gets only what OpenPost returned for it.
      await (relative ? write(operation, idempotencyKey, put) : put({}));
    },

    completeUpload,

    async waitForMedia(mediaId, { workspaceId, deadline, signal }) {
      const operation = 'media.wait';
      const until = typeof deadline === 'number' ? deadline : deadline instanceof Date ? deadline.getTime() : Number.NaN;
      if (!Number.isFinite(until)) throw invalid('the OpenPost media deadline is not a time', operation);
      const late = (retryAfterMs: number | null = null): OpenPostError =>
        new OpenPostError(
          {
            kind: 'timeout',
            message: 'OpenPost had not finished verifying the upload by the deadline',
            operation,
            retryAfterMs
          },
          'media_pending'
        );
      const remaining = until - Date.now();
      if (remaining <= 0) throw late();
      const expiry = AbortSignal.timeout(Math.min(Math.ceil(remaining), MAX_TIMER_MS));
      const either = signal ? AbortSignal.any([signal, expiry]) : expiry;
      let retryAfterMs: number | null = null;
      for (;;) {
        let completion: OpenPostCompletion;
        try {
          completion = await completeUpload(mediaId, { workspaceId, signal: either });
        } catch (error) {
          if (error instanceof OpenPostError && error.kind === 'aborted' && !signal?.aborted && expiry.aborted) {
            throw late(retryAfterMs);
          }
          throw error;
        }
        if (completion.state === 'ready') return completion.media;
        retryAfterMs = completion.retryAfterMs;
        const wait = Math.max(retryAfterMs ?? DEFAULT_PENDING_MS, MIN_PENDING_MS);
        // Fail now rather than sleep into a deadline that no further request can meet.
        if (Date.now() + wait >= until) throw late(retryAfterMs);
        try {
          await sleep(wait, signal);
        } catch {
          throw new OpenPostError({ kind: 'aborted', message: 'the OpenPost request was aborted', operation });
        }
      }
    },

    async createPublication(input, { signal, idempotencyKey } = {}) {
      const operation = 'publications.create';
      const json = checked(publicationInputSchema, input, operation, 'publication');
      return write(operation, idempotencyKey, async (headers) =>
        parse(
          publicationSchema,
          await send({ operation, method: 'POST', path: '/publications', headers, json, ...signalOf(signal) }),
          operation
        )
      );
    },

    async validatePublication(publicationId, { signal, idempotencyKey } = {}) {
      const operation = 'publications.validate';
      const path = `/publications/${segment(publicationId, operation)}/validate`;
      return write(operation, idempotencyKey, async (headers) =>
        parse(validationSchema, await send({ operation, method: 'POST', path, headers, ...signalOf(signal) }), operation)
      );
    },

    schedulePublication: (publicationId, expectedRevision, writeOptions = {}) =>
      command('schedule', publicationId, expectedRevision, writeOptions),

    publishPublicationNow: (publicationId, expectedRevision, writeOptions = {}) =>
      command('publish-now', publicationId, expectedRevision, writeOptions),

    async getPublication(publicationId, { signal } = {}) {
      const operation = 'publications.get';
      const path = `/publications/${segment(publicationId, operation)}`;
      return parse(publicationSchema, await send({ operation, path, ...signalOf(signal) }), operation);
    }
  };
}
