import {
  createHttpClient,
  createRateBudget,
  kindFromStatus,
  ProviderError,
  type FetchLike,
  type HttpClient,
  type HttpResult,
  type ProviderErrorOptions,
  type RateBudget
} from '@formless63/provider-http';
import { z } from 'zod';

/** Reasons a caller can act on. */
export type GatusErrorCode =
  /** Gatus uses OIDC, which has no server-to-server login: use the per-endpoint reads instead. */
  'oidc_required';

export class GatusError extends ProviderError {
  readonly code: GatusErrorCode | null;

  constructor(options: Omit<ProviderErrorOptions, 'provider'> & { code?: GatusErrorCode | null }) {
    super({ ...options, provider: 'Gatus' });
    this.code = options.code ?? null;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

/** The duration buckets Gatus aggregates uptime and response time over. */
export const GATUS_DURATIONS = ['30d', '7d', '24h', '1h'] as const;
export type GatusDuration = (typeof GATUS_DURATIONS)[number];

/**
 * The key Gatus gives an endpoint: group and name each trimmed, lower-cased and with
 * `/ _ . , space # + &` replaced by `-`, then joined with `_`. Not reversible.
 */
export function gatusEndpointKey(group: string, name: string): string {
  const part = (value: string): string => value.trim().toLowerCase().replace(/[/_., #+&]/g, '-');
  return `${part(group)}_${part(name)}`;
}

/** `direct`: the status list is readable. `oidc`: only the unauthenticated reads are. */
export type GatusAuthMode = 'direct' | 'oidc';

export interface GatusConfigProbe {
  oidc: boolean;
  /** Gatus's own flag: whether an OIDC session cookie was valid. Says nothing about Basic auth. */
  authenticated: boolean;
  mode: GatusAuthMode;
}

export interface GatusHealth {
  /** `UP` or `DOWN` as Gatus reports it, or null when absent. */
  status: string | null;
  /** 200 when up, 500 when down. */
  httpStatus: number;
}

/** One endpoint and its latest result. */
export interface GatusEndpointStatus {
  key: string;
  name: string | null;
  group: string | null;
  /** Null until Gatus has evaluated the endpoint. */
  success: boolean | null;
  /** HTTP status of the latest check. */
  httpStatus: number | null;
  /** When the latest check ran, as Gatus wrote it. */
  observedAt: string | null;
  /** How many conditions the latest check failed. Their text is not kept. */
  errorCount: number;
}

export interface GatusUptime {
  key: string;
  duration: GatusDuration;
  /** A fraction from 0 to 1. */
  uptime: number;
}

export interface GatusResponseTime {
  key: string;
  duration: GatusDuration;
  averageMs: number;
}

export interface GatusOptions {
  baseUrl: string;
  /** Basic auth, for a Gatus with `security.basic`. Sent only to the status list. */
  username?: string;
  password?: string;
  fetch?: FetchLike;
  /** Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default 10 burst, 5 per second. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /**
   * Permit `http:` to these hosts, e.g. `isPrivateHost` from `provider-http` for a LAN
   * instance. Basic auth credentials would then cross the network unencrypted.
   */
  allowHttpHost?: (hostname: string) => boolean;
  /** Told about list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface ListEndpointStatusesOptions extends RequestOptions {
  /**
   * Pages through each endpoint's result history, not through endpoints: every endpoint is
   * always returned. Only the newest result of the selected page is reported.
   */
  page?: number;
  pageSize?: number;
}

export interface GatusClient {
  /** Unauthenticated. Reads which security mode Gatus is in; never cached. */
  probeConfig(options?: RequestOptions): Promise<GatusConfigProbe>;
  /** Unauthenticated. Gatus's own liveness; a DOWN answer resolves. */
  health(options?: RequestOptions): Promise<GatusHealth>;
  /**
   * Probes first, then reads every endpoint's latest result. In OIDC mode it throws a
   * `GatusError` with `code: 'oidc_required'` without trying.
   */
  listEndpointStatuses(options?: ListEndpointStatusesOptions): Promise<GatusEndpointStatus[]>;
  /** Unauthenticated in every security mode. */
  endpointUptime(key: string, duration: GatusDuration, options?: RequestOptions): Promise<GatusUptime>;
  /** Unauthenticated in every security mode. */
  endpointResponseTime(key: string, duration: GatusDuration, options?: RequestOptions): Promise<GatusResponseTime>;
}

const configSchema = z.object({ oidc: z.boolean(), authenticated: z.boolean() });
const healthSchema = z.object({ status: z.string().optional() });
const resultSchema = z.object({
  status: z.number().optional(),
  success: z.boolean().optional(),
  timestamp: z.string().optional(),
  errors: z.array(z.string()).nullable().optional()
});
const statusSchema = z.object({
  key: z.string().min(1),
  name: z.string().optional(),
  group: z.string().optional(),
  results: z.array(resultSchema).nullable().optional()
});

function base64(text: string): string {
  return btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(''));
}

/** Reads Gatus's error text: plain text, or `{"error": "..."}` from the config route. */
export function readGatusErrorText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const error = (parsed as Record<string, unknown> | null)?.['error'];
    if (typeof error === 'string') return error;
  } catch {
    // Plain text, the usual case.
  }
  return trimmed;
}

/**
 * A client for the Gatus HTTP API. It only reads: every request is a `GET`.
 */
export function createGatusClient(options: GatusOptions): GatusClient {
  const { username, password } = options;
  if ((username === undefined) !== (password === undefined) || username === '' || password === '') {
    throw new GatusError({ kind: 'invalid_input', message: 'Gatus Basic auth needs both a username and a password' });
  }
  // oxlint-disable-next-line no-control-regex
  if (username !== undefined && /[:\u0000-\u001f\u007f]/.test(username)) {
    throw new GatusError({ kind: 'invalid_input', message: 'the Gatus username is malformed' });
  }
  const authorization =
    username === undefined ? null : `Basic ${base64(`${username}:${password}`)}`;
  let http: HttpClient;
  try {
    http = createHttpClient({
      provider: 'Gatus',
      baseUrl: options.baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: '*/*' },
      secrets: [password, authorization?.slice('Basic '.length)].filter((value): value is string => !!value),
      timeoutMs: options.timeoutMs ?? 15_000,
      rateBudget: options.rateBudget ?? createRateBudget({ provider: 'Gatus', capacity: 10, refillPerSecond: 5 }),
      createError: (input) => new GatusError(input),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof GatusError)) {
      throw new GatusError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  const refused = (operation: string, result: HttpResult): GatusError => {
    const text = readGatusErrorText(result.text);
    return new GatusError({
      kind: kindFromStatus(result.status),
      message: `Gatus refused ${operation} (HTTP ${result.status})${text ? `: ${http.safeText(text)}` : ''}`,
      status: result.status,
      operation,
      retryAfterMs: result.retryAfterMs
    });
  };
  const unreadable = (operation: string, what: string, status: number): GatusError =>
    new GatusError({ kind: 'invalid_response', message: `Gatus answered ${operation} with ${what}`, status, operation });

  async function get(
    operation: string,
    path: string,
    request: RequestOptions & { query?: Record<string, number | undefined>; authorize?: boolean }
  ): Promise<HttpResult> {
    const result = await http.request({
      operation,
      path,
      ...(request.query ? { query: request.query } : {}),
      ...(request.authorize && authorization ? { headers: { authorization } } : {}),
      ...(request.signal ? { signal: request.signal } : {})
    });
    if (result.status < 200 || result.status >= 300) throw refused(operation, result);
    return result;
  }

  function checkDuration(duration: string): void {
    if (!(GATUS_DURATIONS as readonly string[]).includes(duration)) {
      throw new GatusError({ kind: 'invalid_input', message: `the Gatus duration must be one of ${GATUS_DURATIONS.join(', ')}` });
    }
  }
  const endpointPath = (key: string, kind: string, duration: GatusDuration): string => {
    if (key === '') throw new GatusError({ kind: 'invalid_input', message: 'a Gatus endpoint key is required' });
    return `/api/v1/endpoints/${encodeURIComponent(key)}/${kind}/${duration}`;
  };

  async function probeConfig(request: RequestOptions = {}): Promise<GatusConfigProbe> {
    const operation = 'config.get';
    const result = await get(operation, '/api/v1/config', request);
    const parsed = configSchema.safeParse(result.json());
    if (!parsed.success) throw unreadable(operation, 'something other than {oidc, authenticated}', result.status);
    const { oidc, authenticated } = parsed.data;
    return { oidc, authenticated, mode: oidc ? 'oidc' : 'direct' };
  }

  return {
    probeConfig,

    async health(request = {}) {
      const operation = 'health.get';
      // Gatus answers DOWN with HTTP 500 and a JSON body: that is an answer, not a failure.
      const result = await http.request({ operation, path: '/health', ...(request.signal ? { signal: request.signal } : {}) });
      let body: unknown;
      try {
        body = JSON.parse(result.text);
      } catch {
        // An empty or HTML body (a proxy's error page, or a refusal too large to read) is not Gatus.
        if (result.status >= 400) throw refused(operation, result);
        throw unreadable(operation, 'a body that is not JSON', result.status);
      }
      const parsed = healthSchema.safeParse(body);
      if (!parsed.success) throw unreadable(operation, 'an unexpected shape', result.status);
      return { status: parsed.data.status ?? null, httpStatus: result.status };
    },

    async listEndpointStatuses(request = {}) {
      const operation = 'endpoints.statuses';
      const probe = await probeConfig(request);
      if (probe.mode === 'oidc') {
        throw new GatusError({
          kind: 'forbidden',
          code: 'oidc_required',
          message:
            'Gatus uses OIDC, which only browser sessions can pass; read endpointUptime or endpointResponseTime for known keys instead',
          operation
        });
      }
      const result = await get(operation, '/api/v1/endpoints/statuses', {
        authorize: true,
        query: { page: request.page, pageSize: request.pageSize },
        ...(request.signal ? { signal: request.signal } : {})
      });
      const body = result.json();
      if (!Array.isArray(body)) throw unreadable(operation, 'something other than a list', result.status);
      return body.flatMap((row: unknown, index) => {
        const parsed = statusSchema.safeParse(row);
        if (!parsed.success) {
          options.onSkipped?.({ operation, index });
          return [];
        }
        const { key, name, group, results } = parsed.data;
        // Results are oldest first.
        const latest = results?.at(-1);
        return [
          {
            key,
            name: name ?? null,
            group: group ?? null,
            success: latest?.success ?? null,
            httpStatus: latest?.status ?? null,
            observedAt: latest?.timestamp ?? null,
            errorCount: latest?.errors?.length ?? 0
          }
        ];
      });
    },

    async endpointUptime(key, duration, request = {}) {
      checkDuration(duration);
      const operation = 'endpoints.uptime';
      const result = await get(operation, endpointPath(key, 'uptimes', duration), request);
      const text = result.text.trim();
      const uptime = Number(text);
      if (!/^\d+(\.\d+)?$/.test(text) || uptime > 1) throw unreadable(operation, 'something other than a fraction', result.status);
      return { key, duration, uptime };
    },

    async endpointResponseTime(key, duration, request = {}) {
      checkDuration(duration);
      const operation = 'endpoints.responseTime';
      const result = await get(operation, endpointPath(key, 'response-times', duration), request);
      const text = result.text.trim();
      if (!/^\d{1,15}$/.test(text)) throw unreadable(operation, 'something other than whole milliseconds', result.status);
      return { key, duration, averageMs: Number(text) };
    }
  };
}
