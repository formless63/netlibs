import { parseRetryAfter, ProviderError, safeProviderText, type ProviderErrorOptions } from './errors.ts';
import { isPublicHost, type ResolveHost } from './host-guard.ts';
import type { RateBudget } from './rate-budget.ts';
import { isLoopbackHost, isPrivateHost, normalizeBaseUrl, type BaseUrlOptions } from './url.ts';

/** The part of `fetch` this package uses. `globalThis.fetch` satisfies it. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  redirect: 'error' | 'manual';
  /** JSON and string bodies. A request made with another `body` passes it as in `RawFetchInit`. */
  body?: string;
}

/** What `HttpRequest.body` accepts. */
export type RequestBody = string | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>;

/** What `fetch` receives from a client whose requests use `body`. */
export interface RawFetchInit extends Omit<FetchInit, 'body'> {
  body?: RequestBody;
  /** Set for stream bodies, which `fetch` refuses without it. */
  duplex?: 'half';
}

/** A `fetch` that handles every body. It can be passed wherever a `FetchLike` is expected. */
export type RawFetchLike = (url: string, init: RawFetchInit) => Promise<FetchResponse>;

export interface FetchResponse {
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export type QueryValue = string | number | boolean | null | undefined;

export interface HttpRequest {
  /** Label for errors, e.g. `zones.list`. */
  operation: string;
  method?: string;
  /** Appended to the base URL. Build segments with `encodeURIComponent`. */
  path?: string;
  /**
   * An absolute URL to use instead of the base URL and `path`, such as a presigned upload URL. None
   * of the client's headers or base URL parameters are sent, whatever the origin; `headers` are. The
   * host must be public, or be the base URL's own origin.
   */
  url?: string;
  /** Added to the URL. A parameter given here replaces one of the same name in the base URL or `url`. */
  query?: Record<string, QueryValue>;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  json?: unknown;
  /** Sent as is, instead of `json`. A stream can be sent once, so it never follows a redirect. */
  body?: RequestBody;
  /**
   * The media type of `body`, over any `content-type` header. A string needs this or a
   * `content-type` in `headers`; a `Blob` falls back to its own type.
   */
  contentType?: string;
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  text: string;
  retryAfterMs: number | null;
  header(name: string): string | null;
  /** Parses the body, throwing `invalid_response` when it is not JSON. */
  json(): unknown;
}

export interface RedirectPolicy {
  /** Most redirects followed for one request, 1 to 20. Default 5. */
  maxRedirects?: number;
}

/** Why a request or a redirect was refused; `detail.refused` on the error. */
export type RefusalReason =
  /** Not a usable absolute URL, or one with embedded credentials. */
  | 'invalid_url'
  | 'not_https'
  /** A private host, or a name that does not resolve to public addresses only. */
  | 'private_host'
  /** The redirect would carry one of the client's `secrets` to another origin in its URL. */
  | 'credentials'
  /** The redirect would repeat a write in a way that is not certainly what was asked for. */
  | 'write'
  | 'too_many_redirects'
  /** The runtime hides where the redirect goes, as browsers do. */
  | 'opaque_redirect';

export interface HttpClientOptions extends Omit<BaseUrlOptions, 'provider'> {
  provider: string;
  baseUrl: string;
  /** Sent on every request. Values are never placed in errors. */
  headers?: Record<string, string>;
  /** Credential values to strip from any provider text that reaches an error. */
  secrets?: readonly string[];
  fetch?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
  rateBudget?: RateBudget;
  /** Follow redirects, checking each one. Without it, redirects are refused. */
  redirects?: RedirectPolicy;
  /**
   * Resolves host names so that every request and redirect is refused unless its host has only
   * public addresses. It applies to the base URL too. See `isPublicHost` for what it cannot stop.
   */
  resolveHost?: ResolveHost;
  /** Lets a package throw its own subclass. */
  createError?: (options: ProviderErrorOptions) => ProviderError;
}

export interface HttpClient {
  readonly provider: string;
  /** Without its query string, which may hold a credential. */
  readonly baseUrl: string;
  /**
   * Performs one request. Resolves for any HTTP status; throws only without a usable response. An
   * oversized error answer resolves with its status and an empty `text`.
   */
  request(request: HttpRequest): Promise<HttpResult>;
  /** Builds an error with provider text already made safe. */
  error(options: Omit<ProviderErrorOptions, 'provider'>): ProviderError;
  /** Strips credentials and control characters from provider text. */
  safeText(text: string, maxLength?: number): string;
}

export const DEFAULT_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5_000_000;

/** Rejects values that would break out of a header. */
export function assertHeaderSafe(provider: string, label: string, value: unknown): string {
  // oxlint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ProviderError({
      provider,
      kind: 'invalid_input',
      message: `the ${provider} ${label} is missing or malformed`
    });
  }
  return value.trim();
}

class TooLarge extends Error {
  status?: number;
}

/** Reads at most `limit` bytes, so a hostile or broken server cannot exhaust memory. */
export async function readBounded(response: FetchResponse, limit: number): Promise<string> {
  const declared = Number(response.headers?.get('content-length') ?? Number.NaN);
  if (declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > limit) throw new TooLarge();
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** A network error code such as ECONNREFUSED. Anything else could echo a URL. */
function networkCode(error: unknown): string | null {
  for (const candidate of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = (candidate as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code)) return code;
  }
  return null;
}

/**
 * Adds parameters to a URL. Its own parameters keep their exact spelling, which a signature may
 * depend on, except those `query` replaces.
 */
function withQuery(url: string, fixed: string, query: Record<string, QueryValue> | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) params.append(key, String(value));
  }
  const kept =
    params.size === 0
      ? fixed
      : fixed
          .split('&')
          .filter((pair) => ![...new URLSearchParams(pair).keys()].some((key) => params.has(key)))
          .join('&');
  const text = [kept, params.toString()].filter((part) => part !== '').join('&');
  return text === '' ? url : `${url}${url.includes('?') ? '&' : '?'}${text}`;
}

/** Shorter base URL parameters are more likely a version or a flag than a credential. */
const MIN_SECRET_PARAMETER = 8;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The only headers that follow a redirect to another origin. Any other might be a credential. */
const CROSS_ORIGIN_HEADERS: ReadonlySet<string> = new Set(['accept', 'accept-language', 'range', 'user-agent']);

const REFUSALS: Readonly<Record<RefusalReason, string>> = {
  invalid_url: 'the address is not a plain absolute URL',
  not_https: 'the address does not use https',
  private_host: 'the host is not public',
  credentials: 'the address carries a credential to another origin',
  write: 'it would repeat a write',
  too_many_redirects: 'there were too many',
  opaque_redirect: 'this runtime does not show where it goes'
};

class Refused extends Error {
  readonly reason: RefusalReason;
  /** The status of the redirect, or null when the request itself was refused. */
  readonly status: number | null;

  constructor(reason: RefusalReason, status: number | null) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

/** One request on the wire. */
interface Hop {
  href: string;
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: RequestBody | undefined;
}

function filterHeaders(headers: Record<string, string>, keep: (name: string) => boolean): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => keep(name.toLowerCase())));
}

/** `Uint8Array`, `Blob`, ... by tag, which also holds for objects from another realm. */
function bodyType(body: unknown): string | null {
  if (typeof body === 'string') return 'string';
  const tag = Object.prototype.toString.call(body).slice(8, -1);
  if (tag === 'File') return 'Blob';
  return ['Uint8Array', 'ArrayBuffer', 'Blob', 'ReadableStream'].includes(tag) ? tag : null;
}

const isGetOrHead = (method: string): boolean => /^(get|head)$/i.test(method);

/**
 * A small request function with the safety rules every provider client needs:
 * redirects are refused, or followed under a policy that never takes the
 * client's headers or a request body to another origin; responses are
 * size-bounded, requests time out, and nothing from the request or the
 * transport error can reach a thrown message.
 */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  const { provider } = options;
  const base = new URL(normalizeBaseUrl(options.baseUrl, { ...options, provider }));
  const baseUrl = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  // Only a request with a raw `body` gives `fetch` more than `FetchInit` promises.
  const doFetch: RawFetchLike = options.fetch
    ? (options.fetch as RawFetchLike)
    : (url, init) => globalThis.fetch(url, init as RequestInit);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const limit = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const secrets = [
    ...(options.secrets ?? []),
    ...[...base.searchParams.values()].filter((value) => value.length >= MIN_SECRET_PARAMETER)
  ];
  const maxRedirects = options.redirects ? (options.redirects.maxRedirects ?? 5) : null;
  const localMock = options.allowLoopbackHttp === true && isLoopbackHost(base.hostname);
  const makeError = options.createError ?? ((input: ProviderErrorOptions) => new ProviderError(input));
  const error: HttpClient['error'] = (input) => makeError({ ...input, provider });
  const safeText: HttpClient['safeText'] = (text, maxLength) =>
    safeProviderText(text, secrets, maxLength);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw error({ kind: 'invalid_input', message: `the ${provider} timeout must be positive` });
  }
  if (maxRedirects !== null && !(Number.isInteger(maxRedirects) && maxRedirects >= 1 && maxRedirects <= 20)) {
    throw error({ kind: 'invalid_input', message: `the ${provider} redirect limit must be 1 to 20` });
  }

  /** Refuses a destination before anything is sent to it. `known`: its origin was already accepted. */
  async function checkDestination(
    url: URL,
    known: boolean,
    redirectStatus: number | null,
    signal: AbortSignal
  ): Promise<void> {
    if (url.username !== '' || url.password !== '') throw new Refused('invalid_url', redirectStatus);
    try {
      normalizeBaseUrl(`${url.protocol}//${url.host}`, { ...options, provider });
    } catch {
      throw new Refused('not_https', redirectStatus);
    }
    if (localMock && isLoopbackHost(url.hostname)) return;
    if (!known && isPrivateHost(url.hostname)) throw new Refused('private_host', redirectStatus);
    const { resolveHost } = options;
    if (resolveHost && !(await isPublicHost(url.hostname, { resolveHost, signal }))) {
      throw new Refused('private_host', redirectStatus);
    }
  }

  function carriesSecret(url: URL): boolean {
    let path = url.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      // Not valid percent-encoding: the raw form is all there is.
    }
    const text = [url.href, path, ...[...url.searchParams].flat()].join('\n');
    return safeProviderText(text, secrets, Infinity) !== safeProviderText(text, [], Infinity);
  }

  /** Where a redirect leads, or null when the response is not one. */
  async function nextHop(response: FetchResponse, from: Hop, followed: number, signal: AbortSignal): Promise<Hop | null> {
    const { status } = response;
    if (status === 0) throw new Refused('opaque_redirect', null);
    const location = response.headers?.get('location') ?? null;
    if (!REDIRECT_STATUSES.has(status) || location === null) return null;
    await response.body?.cancel().catch(() => undefined);
    if (followed >= maxRedirects!) throw new Refused('too_many_redirects', status);
    let url: URL;
    try {
      url = new URL(location, from.url);
    } catch {
      throw new Refused('invalid_url', status);
    }
    url.hash = '';
    const sameOrigin = url.origin === from.url.origin;
    const reads = isGetOrHead(from.method);
    // 303 says "read the result there". 307 and 308 say "repeat this there", which only the same
    // origin may ask for. 301 and 302 on a write are ambiguous, so they are not guessed at.
    const becomesGet = status === 303 && !reads;
    if (!reads && !becomesGet) {
      const repeatable = (status === 307 || status === 308) && bodyType(from.body) !== 'ReadableStream';
      if (!sameOrigin || !repeatable) throw new Refused('write', status);
    }
    await checkDestination(url, sameOrigin, status, signal);
    if (!sameOrigin && carriesSecret(url)) throw new Refused('credentials', status);
    return {
      href: url.href,
      url,
      method: becomesGet ? 'GET' : from.method,
      // Headers dropped here never come back, even if a later redirect returns to the first origin.
      headers: filterHeaders(
        from.headers,
        (name) => (sameOrigin || CROSS_ORIGIN_HEADERS.has(name)) && !(becomesGet && name.startsWith('content-'))
      ),
      body: sameOrigin && !becomesGet ? from.body : undefined
    };
  }

  /** Builds the first hop, or throws `invalid_input` before anything is spent on the request. */
  function firstHop(input: HttpRequest): Hop {
    const { operation, body } = input;
    const invalid = (what: string, refused?: RefusalReason): ProviderError =>
      error({
        kind: 'invalid_input',
        message: `the ${provider} request ${what}`,
        operation,
        detail: refused ? { refused } : {}
      });
    const absolute = input.url !== undefined;
    if (absolute && input.path !== undefined) throw invalid('has both a url and a path');
    let url: URL;
    let href: string;
    try {
      if (input.url !== undefined) {
        const target = new URL(input.url);
        const fixed = target.search.slice(1);
        target.search = '';
        target.hash = '';
        href = withQuery(target.href, fixed, input.query);
      } else {
        href = withQuery(`${baseUrl}${input.path ?? ''}`, base.search.slice(1), input.query);
      }
      url = new URL(href);
    } catch {
      throw invalid('does not have a valid URL', 'invalid_url');
    }
    // A path such as `.example.net` or `@example.net` would otherwise change the host.
    if (!absolute && url.origin !== base.origin) throw invalid('path leaves the base URL', 'invalid_url');

    const method = input.method ?? 'GET';
    const clientHeaders = absolute ? {} : options.headers;
    if (body === undefined) {
      if (input.contentType !== undefined) throw invalid('has a contentType without a body');
      return {
        href,
        url,
        method,
        headers: {
          ...(input.json === undefined ? {} : { 'content-type': 'application/json' }),
          ...clientHeaders,
          ...input.headers
        },
        body: input.json === undefined ? undefined : JSON.stringify(input.json)
      };
    }
    const type = bodyType(body);
    if (type === null) throw invalid('body is not a string, bytes, Blob or stream');
    if (input.json !== undefined) throw invalid('has both a json and a body');
    if (isGetOrHead(method)) throw invalid(`cannot send a body with ${method.toUpperCase()}`);
    if (type === 'ReadableStream' && (body as ReadableStream).locked) throw invalid('body stream is already in use');
    const notType = (name: string): boolean => name !== 'content-type';
    const own = Object.entries(input.headers ?? {}).find(([name]) => !notType(name.toLowerCase()))?.[1];
    const contentType = input.contentType ?? own ?? (type === 'Blob' ? (body as Blob).type || undefined : undefined);
    if (contentType === undefined && type === 'string') throw invalid('has a string body without a content type');
    // oxlint-disable-next-line no-control-regex
    if (contentType !== undefined && (contentType.trim() === '' || /[\u0000-\u001f\u007f]/.test(contentType))) {
      throw invalid('content type is malformed');
    }
    return {
      href,
      url,
      method,
      headers: {
        // The client's own content type describes its usual bodies, not this one.
        ...filterHeaders(clientHeaders ?? {}, notType),
        ...filterHeaders(input.headers ?? {}, notType),
        ...(contentType === undefined ? {} : { 'content-type': contentType })
      },
      body
    };
  }

  return {
    provider,
    baseUrl,
    error,
    safeText,
    async request(input) {
      const { operation } = input;
      let hop = firstHop(input);
      try {
        await options.rateBudget?.acquire(1, input.signal ? { signal: input.signal } : {});
      } catch (cause) {
        if (cause instanceof ProviderError) {
          throw error({
            kind: cause.kind,
            message: cause.message,
            operation,
            retryAfterMs: cause.retryAfterMs,
            detail: cause.detail
          });
        }
        throw cause;
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
      const failure = (cause: unknown): ProviderError => {
        if (cause instanceof Refused) {
          const redirect = cause.status !== null || cause.reason === 'opaque_redirect';
          return error({
            kind: redirect ? 'invalid_response' : 'invalid_input',
            message: `refusing the ${provider} ${redirect ? 'redirect' : 'request'}: ${REFUSALS[cause.reason]}`,
            status: cause.status,
            operation,
            detail: { refused: cause.reason }
          });
        }
        if (cause instanceof TooLarge) {
          return error({
            kind: 'invalid_response',
            message: `the ${provider} answer is too large (over ${limit} bytes)`,
            status: cause.status ?? null,
            operation
          });
        }
        if (input.signal?.aborted) {
          return error({ kind: 'aborted', message: `the ${provider} request was aborted`, operation });
        }
        if (timeout.aborted || (cause as Error | null)?.name === 'TimeoutError') {
          return error({
            kind: 'timeout',
            message: `${provider} did not answer within ${timeoutMs} ms`,
            operation
          });
        }
        const code = networkCode(cause);
        return error({
          kind: 'unavailable',
          message: `${provider} could not be reached${code ? ` (${code})` : ''}`,
          operation,
          detail: code ? { networkCode: code } : {}
        });
      };

      try {
        signal.throwIfAborted();
        await checkDestination(hop.url, hop.url.origin === base.origin, null, signal);
        let response: FetchResponse;
        for (let followed = 0; ; followed += 1) {
          response = await doFetch(hop.href, {
            method: hop.method,
            headers: hop.headers,
            signal,
            redirect: maxRedirects === null ? 'error' : 'manual',
            ...(hop.body === undefined ? {} : { body: hop.body }),
            ...(bodyType(hop.body) === 'ReadableStream' ? { duplex: 'half' as const } : {})
          });
          const next = maxRedirects === null ? null : await nextHop(response, hop, followed, signal);
          if (next === null) break;
          signal.throwIfAborted();
          hop = next;
        }
        let text: string;
        try {
          text = await readBounded(response, limit);
        } catch (cause) {
          // An oversized refusal still says what happened: keep its status, drop its body.
          if (!(cause instanceof TooLarge)) throw cause;
          if (response.status >= 200 && response.status < 300) {
            cause.status = response.status;
            throw cause;
          }
          text = '';
        }
        const header = (name: string): string | null => response.headers?.get(name) ?? null;
        return {
          status: response.status,
          text,
          retryAfterMs: parseRetryAfter(header('retry-after')),
          header,
          json() {
            try {
              return JSON.parse(text) as unknown;
            } catch {
              throw error({
                kind: 'invalid_response',
                message: `the ${provider} answer is not JSON`,
                status: response.status,
                operation
              });
            }
          }
        };
      } catch (cause) {
        throw failure(cause);
      }
    }
  };
}
