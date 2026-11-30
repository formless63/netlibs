import {
  assertHeaderSafe,
  createHttpClient,
  createRateBudget,
  kindFromStatus,
  ProviderError,
  safeProviderText,
  type FetchLike,
  type HttpClient,
  type ProviderErrorOptions,
  type RateBudget
} from '@formless63/provider-http';

import { deviceRows, parseDevice, type TailscaleDevice } from './model.ts';

export * from './model.ts';

export class TailscaleError extends ProviderError {
  constructor(options: Omit<ProviderErrorOptions, 'provider'>) {
    super({ ...options, provider: 'Tailscale' });
  }
}

export const TAILSCALE_DEFAULT_BASE_URL = 'https://api.tailscale.com';
/** `-` is the tailnet the credential belongs to. */
export const TAILSCALE_DEFAULT_TAILNET = '-';
export const TAILSCALE_OAUTH_TOKEN_PATH = '/api/v2/oauth/token';

export type TailscaleAuth =
  /** An API access token from the admin console's Keys page. It expires after 1 to 90 days. */
  | { type: 'token'; token: string }
  /**
   * An OAuth client. Access tokens are exchanged for it as needed (they last an hour) and kept in memory
   * only. Give it a read scope such as `devices:core:read`.
   */
  | { type: 'oauth'; clientId: string; clientSecret: string; scopes?: readonly string[] };

export interface TailscaleOptions {
  auth: TailscaleAuth;
  /** Default `-`, the credential's own tailnet. */
  tailnet?: string;
  /** Default `https://api.tailscale.com`. */
  baseUrl?: string;
  fetch?: FetchLike;
  /** Per request. Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default 8 burst, 2 per second; Tailscale publishes no limit. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /** Told about list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
  /** Test seam for OAuth token expiry. */
  now?: () => number;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface TailscaleProbe {
  /** False when Tailscale refused the credential (HTTP 401 or 403). */
  authenticated: boolean;
  /** Null when not authenticated. */
  deviceCount: number | null;
}

export interface TailscaleClient {
  readonly tailnet: string;
  /** The cheapest authenticated read (Tailscale has no whoami). Rejects unless the credential was refused. */
  probe(options?: RequestOptions): Promise<TailscaleProbe>;
  listDevices(options?: RequestOptions): Promise<TailscaleDevice[]>;
  /** By `nodeId` or legacy id. Null when Tailscale does not know it. */
  getDevice(deviceId: string, options?: RequestOptions): Promise<TailscaleDevice | null>;
}

/** Re-exchange an OAuth access token this long before Tailscale says it expires. */
const EXPIRY_MARGIN_MS = 60_000;
/** Marks a request whose JSON body is sent form-encoded instead. Never leaves this package. */
const FORM_HEADER = 'x-tailscale-client-form';

const segment = encodeURIComponent;

function asciiBase64(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}

/**
 * A read-only client for the Tailscale API. The only request that is not a GET is the OAuth token
 * exchange. Tailscale's device scopes grant writes as well as reads, so a narrow scope, not this
 * client, is what limits a credential.
 */
export function createTailscaleClient(options: TailscaleOptions): TailscaleClient {
  const { auth } = options;
  const tailnet = options.tailnet ?? TAILSCALE_DEFAULT_TAILNET;
  const now = options.now ?? Date.now;
  const userFetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const fetch: FetchLike = (url, init) => {
    if (init.headers[FORM_HEADER] === undefined) return userFetch(url, init);
    const { [FORM_HEADER]: _marker, ...headers } = init.headers;
    const fields = JSON.parse(init.body ?? '{}') as Record<string, string>;
    return userFetch(url, {
      ...init,
      headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString()
    });
  };

  let http: HttpClient;
  let staticSecrets: string[];
  let basic: string | null = null;
  try {
    if (typeof tailnet !== 'string' || tailnet.trim() === '') {
      throw new TailscaleError({ kind: 'invalid_input', message: 'the Tailscale tailnet is empty' });
    }
    if (auth?.type === 'token') {
      const token = assertHeaderSafe('Tailscale', 'API access token', auth.token);
      // Basic auth with the token as user name and an empty password, as Tailscale documents.
      basic = `Basic ${asciiBase64(`${token}:`)}`;
      staticSecrets = [token];
    } else if (auth?.type === 'oauth') {
      assertHeaderSafe('Tailscale', 'OAuth client id', auth.clientId);
      staticSecrets = [assertHeaderSafe('Tailscale', 'OAuth client secret', auth.clientSecret)];
    } else {
      throw new TailscaleError({ kind: 'invalid_input', message: 'Tailscale auth must be a token or an OAuth client' });
    }
    http = createHttpClient({
      provider: 'Tailscale',
      baseUrl: options.baseUrl ?? TAILSCALE_DEFAULT_BASE_URL,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      headers: { accept: 'application/json' },
      fetch,
      timeoutMs: options.timeoutMs ?? 15_000,
      rateBudget:
        options.rateBudget ?? createRateBudget({ provider: 'Tailscale', capacity: 8, refillPerSecond: 2 }),
      createError: (input) => new TailscaleError(input),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof TailscaleError)) {
      throw new TailscaleError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  let accessToken: { value: string; expiresAt: number } | null = null;
  let exchanging: Promise<string> | null = null;
  const secrets = (): string[] => (accessToken ? [...staticSecrets, accessToken.value] : staticSecrets);

  async function call(
    operation: string,
    path: string,
    input: RequestOptions & { authorization: string | null; form?: Record<string, string>; query?: Record<string, string> }
  ): Promise<{ status: number; body: unknown }> {
    const result = await http.request({
      operation,
      path,
      headers: {
        ...(input.form ? { [FORM_HEADER]: '1' } : {}),
        ...(input.authorization ? { authorization: input.authorization } : {})
      },
      ...(input.form ? { method: 'POST', json: input.form } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.signal ? { signal: input.signal } : {})
    });
    let body: unknown = null;
    let json = true;
    try {
      body = result.text === '' ? null : JSON.parse(result.text);
    } catch {
      json = false;
    }
    if (result.status >= 200 && result.status < 300) {
      if (!json) {
        throw new TailscaleError({
          kind: 'invalid_response',
          message: `the Tailscale answer to ${operation} is not JSON`,
          status: result.status,
          operation
        });
      }
      return { status: result.status, body };
    }
    const raw = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['message'] : undefined;
    const message = typeof raw === 'string' && raw !== '' ? `: ${safeProviderText(raw, secrets())}` : '';
    throw new TailscaleError({
      kind: kindFromStatus(result.status),
      message: `Tailscale refused ${operation} (HTTP ${result.status})${message}`,
      status: result.status,
      operation,
      retryAfterMs: result.retryAfterMs
    });
  }

  /** RFC 6749 client-credentials exchange. Concurrent callers share one exchange. */
  function exchange(signal: AbortSignal | undefined): Promise<string> {
    if (auth.type !== 'oauth') throw new Error('unreachable');
    exchanging ??= (async () => {
      const { body } = await call('oauth.token', TAILSCALE_OAUTH_TOKEN_PATH, {
        authorization: null,
        form: {
          grant_type: 'client_credentials',
          client_id: auth.clientId.trim(),
          client_secret: auth.clientSecret.trim(),
          ...(auth.scopes && auth.scopes.length > 0 ? { scope: auth.scopes.join(' ') } : {})
        },
        ...(signal ? { signal } : {})
      });
      const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
      const token = record['access_token'];
      const expiresIn = record['expires_in'];
      if (typeof token !== 'string' || token === '' || /[\u0000-\u001f\u007f\s]/.test(token)) {
        throw new TailscaleError({
          kind: 'invalid_response',
          message: 'Tailscale accepted the OAuth client but returned no usable access token',
          operation: 'oauth.token'
        });
      }
      const lifetimeMs = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn * 1000 : 3_600_000;
      accessToken = { value: token, expiresAt: now() + lifetimeMs - EXPIRY_MARGIN_MS };
      return token;
    })().finally(() => {
      exchanging = null;
    });
    return exchanging;
  }

  async function authorization(signal: AbortSignal | undefined): Promise<string> {
    if (basic !== null) return basic;
    const cached = accessToken && accessToken.expiresAt > now() ? accessToken.value : await exchange(signal);
    return `Bearer ${cached}`;
  }

  /**
   * Runs an authenticated read. An OAuth access token refused with 401 is exchanged again, once.
   * An API access token is never retried: an expired token stays expired.
   */
  async function authenticated<T>(signal: AbortSignal | undefined, run: (authorization: string) => Promise<T>): Promise<T> {
    const header = await authorization(signal);
    try {
      return await run(header);
    } catch (error) {
      if (auth.type !== 'oauth' || !(error instanceof TailscaleError) || error.status !== 401) throw error;
      if (accessToken && `Bearer ${accessToken.value}` === header) accessToken = null;
      return await run(await authorization(signal));
    }
  }

  const devicesPath = `/api/v2/tailnet/${segment(tailnet.trim())}/devices`;

  async function deviceList({ signal }: RequestOptions): Promise<unknown[]> {
    return authenticated(signal, async (header) => {
      const { body } = await call('devices.list', devicesPath, {
        authorization: header,
        query: { fields: 'default' },
        ...(signal ? { signal } : {})
      });
      const rows = deviceRows(body);
      if (rows === null) {
        throw new TailscaleError({
          kind: 'invalid_response',
          message: 'Tailscale answered devices.list in an unexpected shape',
          operation: 'devices.list'
        });
      }
      return rows;
    });
  }

  return {
    tailnet,

    async probe(request = {}) {
      try {
        return { authenticated: true, deviceCount: (await deviceList(request)).length };
      } catch (error) {
        if (error instanceof TailscaleError && (error.kind === 'unauthorized' || error.kind === 'forbidden')) {
          return { authenticated: false, deviceCount: null };
        }
        throw error;
      }
    },

    async listDevices(request = {}) {
      const rows = await deviceList(request);
      return rows.flatMap((row, index) => {
        const device = parseDevice(row);
        if (device === null) options.onSkipped?.({ operation: 'devices.list', index });
        return device === null ? [] : [device];
      });
    },

    async getDevice(deviceId, { signal } = {}) {
      if (typeof deviceId !== 'string' || deviceId.trim() === '') {
        throw new TailscaleError({ kind: 'invalid_input', message: 'a Tailscale device id is required' });
      }
      try {
        return await authenticated(signal, async (header) => {
          const { body } = await call('devices.get', `/api/v2/device/${segment(deviceId.trim())}`, {
            authorization: header,
            query: { fields: 'default' },
            ...(signal ? { signal } : {})
          });
          const device = parseDevice(body);
          if (device === null) {
            throw new TailscaleError({
              kind: 'invalid_response',
              message: 'Tailscale answered devices.get in an unexpected shape',
              operation: 'devices.get'
            });
          }
          return device;
        });
      } catch (error) {
        if (error instanceof TailscaleError && error.kind === 'not_found') return null;
        throw error;
      }
    }
  };
}
