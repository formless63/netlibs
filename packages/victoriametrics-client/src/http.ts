import {
  createHttpClient,
  kindFromStatus,
  ProviderError,
  type FetchLike,
  type HttpClient,
  type ProviderErrorOptions,
  type RateBudget
} from '@formless63/provider-http';

export type VictoriaProduct = 'VictoriaMetrics' | 'VictoriaLogs';

/** Reasons a caller can act on. */
export type VictoriaErrorCode =
  /** The store rejected the PromQL or LogsQL. Fix the query; retrying will not help. */
  'bad_query';

export class VictoriaError extends ProviderError {
  readonly code: VictoriaErrorCode | null;

  constructor(options: ProviderErrorOptions & { code?: VictoriaErrorCode | null }) {
    super(options);
    this.code = options.code ?? null;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

export type VictoriaAuth = { bearerToken: string } | { username: string; password: string };

export interface VictoriaOptions {
  baseUrl: string;
  /** For a store behind vmauth or `-httpAuth.*`. Sent only in the `authorization` header. */
  auth?: VictoriaAuth;
  fetch?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** None by default: these are your own stores. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /**
   * Permit `http:` to these hosts, e.g. `isPrivateHost` from `provider-http` for a store on a
   * private network. Refused together with `auth`, which would then cross unencrypted.
   */
  allowHttpHost?: (hostname: string) => boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

function base64(text: string): string {
  return btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(''));
}

/**
 * Sends each request's parameters as a form body instead of a query string, so queries never
 * appear in a URL (or in a proxy's access log) and are not limited by URL length.
 */
function formPost(fetch: FetchLike): FetchLike {
  return (url, init) => {
    const target = new URL(url);
    const body = target.searchParams.toString();
    target.search = '';
    return fetch(target.toString(), {
      ...init,
      method: 'POST',
      headers: { ...init.headers, 'content-type': 'application/x-www-form-urlencoded' },
      body
    });
  };
}

/** Reads a store's error text: Prometheus-style `{"error": ...}` JSON, or plain text. */
export function readVictoriaErrorText(text: string): { message: string | null; errorType: string | null } {
  const trimmed = text.trim();
  if (trimmed === '') return { message: null, errorType: null };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
    if (typeof parsed?.['error'] === 'string') {
      return { message: parsed['error'], errorType: typeof parsed['errorType'] === 'string' ? parsed['errorType'] : null };
    }
  } catch {
    // VictoriaLogs answers in plain text.
  }
  return { message: trimmed, errorType: null };
}

export interface VictoriaTransport {
  /** POSTs a form and returns the body of a 2xx answer. */
  post(operation: string, path: string, form: Record<string, string | string[] | undefined>, request: RequestOptions): Promise<string>;
  error(options: Omit<ProviderErrorOptions, 'provider'> & { code?: VictoriaErrorCode }): VictoriaError;
  /** Strips credentials and control characters from store text. */
  safeText(text: string, maxLength?: number): string;
}

export function createTransport(provider: VictoriaProduct, options: VictoriaOptions, defaultTimeoutMs: number): VictoriaTransport {
  const make = (input: ProviderErrorOptions & { code?: VictoriaErrorCode }): VictoriaError => new VictoriaError(input);
  const { auth } = options;
  let authorization: string | null = null;
  const secrets: string[] = [];
  if (auth !== undefined) {
    const value = 'bearerToken' in auth ? auth.bearerToken : `${auth.username}:${auth.password}`;
    // oxlint-disable-next-line no-control-regex
    const malformed = (text: unknown): boolean => typeof text !== 'string' || text.trim() === '' || /[\u0000-\u001f\u007f]/.test(text);
    if ('bearerToken' in auth ? malformed(auth.bearerToken) : malformed(auth.username) || malformed(auth.password) || auth.username.includes(':')) {
      throw make({ provider, kind: 'invalid_input', message: `the ${provider} credentials are missing or malformed` });
    }
    authorization = 'bearerToken' in auth ? `Bearer ${auth.bearerToken}` : `Basic ${base64(value)}`;
    secrets.push('bearerToken' in auth ? auth.bearerToken : auth.password, authorization.slice(authorization.indexOf(' ') + 1));
  }
  let http: HttpClient;
  try {
    http = createHttpClient({
      provider,
      baseUrl: options.baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      // Credentials are never sent over plain http to a non-loopback host.
      ...(options.allowHttpHost && auth === undefined ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: 'application/json', ...(authorization ? { authorization } : {}) },
      secrets,
      timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
      ...(options.rateBudget ? { rateBudget: options.rateBudget } : {}),
      createError: make,
      fetch: formPost(options.fetch ?? ((url, init) => globalThis.fetch(url, init))),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof VictoriaError)) {
      throw make({ provider, kind: error.kind, message: error.message });
    }
    throw error;
  }

  return {
    error: (input) => make({ ...input, provider }),
    safeText: (text, maxLength) => http.safeText(text, maxLength),
    async post(operation, path, form, request) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(form)) {
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) params.append(key, item);
      }
      // formPost moves these parameters from the URL into the body before anything is sent.
      const result = await http.request({
        operation,
        path: `${path}?${params.toString()}`,
        ...(request.signal ? { signal: request.signal } : {})
      });
      if (result.status >= 200 && result.status < 300) return result.text;
      const { message, errorType } = readVictoriaErrorText(result.text);
      const badQuery = result.status === 400 || result.status === 422;
      throw make({
        provider,
        kind: kindFromStatus(result.status),
        ...(badQuery ? { code: 'bad_query' as const } : {}),
        message: `${provider} refused ${operation} (HTTP ${result.status})${message ? `: ${http.safeText(message, 300)}` : ''}`,
        status: result.status,
        operation,
        providerCode: errorType,
        retryAfterMs: result.retryAfterMs
      });
    }
  };
}
