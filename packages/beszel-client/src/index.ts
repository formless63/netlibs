import {
  createHttpClient,
  createRateBudget,
  kindFromStatus,
  ProviderError,
  safeProviderText,
  type FetchLike,
  type HttpClient,
  type HttpResult,
  type ProviderErrorOptions,
  type QueryValue,
  type RateBudget
} from '@formless63/provider-http';
import { z } from 'zod';

export class BeszelError extends ProviderError {
  constructor(options: Omit<ProviderErrorOptions, 'provider'>) {
    super({ ...options, provider: 'Beszel' });
  }
}

/** The paths this client requests. The login is its only `POST`; nothing else is written. */
export const BESZEL_PATHS = {
  health: '/api/health',
  login: '/api/collections/users/auth-with-password',
  systems: '/api/collections/systems/records'
} as const;

/** Systems asked for per page. */
export const BESZEL_PAGE_SIZE = 200;
/** The most pages a list may take before it is an error. */
export const BESZEL_MAX_PAGES = 25;

/** One monitored machine. Every field but the id may be missing on another hub version. */
export interface BeszelSystem {
  /** The record id. */
  id: string;
  name: string | null;
  host: string | null;
  port: number | null;
  /** Verbatim, e.g. `up`, `down`, `paused`, `pending`; `""` when absent. */
  status: string;
  /** The record's last update, as the hub wrote it. */
  updated: string | null;
  /** How many users the system is shared with. The ids are not kept. */
  sharedWithCount: number;
}

export interface BeszelHealth {
  httpStatus: number;
  /** e.g. `API is healthy.` */
  message: string | null;
}

/** `{status or code, message}` from a PocketBase error body; both null when it is not one. */
export interface PocketBaseErrorEnvelope {
  status: number | null;
  message: string | null;
}

export function readPocketBaseError(body: unknown): PocketBaseErrorEnvelope {
  const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const status = typeof record['status'] === 'number' ? record['status'] : typeof record['code'] === 'number' ? record['code'] : null;
  // `data` holds per-field context keyed by input names (for a login, the identity): never read.
  return { status, message: typeof record['message'] === 'string' ? record['message'] : null };
}

export interface BeszelOptions {
  baseUrl: string;
  /** A Beszel user, ideally one with the `readonly` role. Not a PocketBase superuser. */
  email: string;
  password: string;
  fetch?: FetchLike;
  /** Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default 10 burst, 5 per second. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /** Permit `http:` to these hosts. The password and token would cross the network unencrypted. */
  allowHttpHost?: (hostname: string) => boolean;
  /** Told about list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
  /** Test seam for token expiry. */
  now?: () => number;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface ListSystemsOptions extends RequestOptions {
  /** A PocketBase filter, sent verbatim, e.g. `status = "up"`. */
  filter?: string;
}

export interface BeszelClient {
  /** Unauthenticated. */
  health(options?: RequestOptions): Promise<BeszelHealth>;
  /** Every system the user can see, read to the end. Logs in when needed. */
  listSystems(options?: ListSystemsOptions): Promise<BeszelSystem[]>;
}

const listSchema = z.object({
  totalPages: z.number().optional(),
  items: z.array(z.unknown())
});
const systemSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  host: z.string().optional(),
  port: z.union([z.string(), z.number()]).optional(),
  status: z.string().optional(),
  updated: z.string().optional(),
  users: z.array(z.unknown()).optional()
});
const loginSchema = z.object({ token: z.string().min(1) });
const healthSchema = z.object({ message: z.string().optional() });

function toPort(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const port = typeof value === 'number' ? value : /^\d{1,5}$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/** A JWT's `exp` in milliseconds, or null. The token is not verified: the hub does that. */
export function tokenExpiry(token: string): number | null {
  const payload = token.split('.')[1];
  if (payload === undefined) return null;
  try {
    const json: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const exp = (json as Record<string, unknown> | null)?.['exp'];
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Log in again this long before a token expires. */
const EXPIRY_MARGIN_MS = 60_000;
/** How long to keep a token whose expiry cannot be read. */
const OPAQUE_TOKEN_MS = 5 * 60_000;

/**
 * A read-only client for a Beszel hub (a PocketBase application). It logs in as an ordinary
 * user, keeps the token in memory, and never modifies a record.
 */
export function createBeszelClient(options: BeszelOptions): BeszelClient {
  const { email, password } = options;
  if (typeof email !== 'string' || email.trim() === '' || typeof password !== 'string' || password === '') {
    throw new BeszelError({ kind: 'invalid_input', message: 'Beszel needs both an email and a password' });
  }
  const now = options.now ?? Date.now;
  let http: HttpClient;
  try {
    http = createHttpClient({
      provider: 'Beszel',
      baseUrl: options.baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: 'application/json' },
      timeoutMs: options.timeoutMs ?? 15_000,
      rateBudget: options.rateBudget ?? createRateBudget({ provider: 'Beszel', capacity: 10, refillPerSecond: 5 }),
      createError: (input) => new BeszelError(input),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof BeszelError)) {
      throw new BeszelError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  let session: { token: string; renewAt: number } | null = null;
  const safe = (text: string): string => safeProviderText(text, [password, email, ...(session ? [session.token] : [])]);

  const refused = (operation: string, result: HttpResult, body: unknown): BeszelError => {
    const envelope = readPocketBaseError(body);
    // PocketBase answers a wrong identity or password with 400 "Failed to authenticate.".
    const kind = operation === 'auth.login' && result.status === 400 ? 'unauthorized' : kindFromStatus(result.status);
    return new BeszelError({
      kind,
      message: `Beszel refused ${operation} (HTTP ${result.status})${envelope.message ? `: ${safe(envelope.message)}` : ''}`,
      status: result.status,
      operation,
      retryAfterMs: result.retryAfterMs,
      detail:
        envelope.status === null && envelope.message === null
          ? { notEnvelope: true }
          : envelope.status !== null && envelope.status !== result.status
            ? { envelopeStatus: envelope.status }
            : {}
    });
  };

  async function call(
    operation: string,
    path: string,
    request: RequestOptions & { query?: Record<string, QueryValue>; json?: unknown; token?: string }
  ): Promise<unknown> {
    const result = await http.request({
      operation,
      path,
      ...(request.json === undefined ? {} : { method: 'POST', json: request.json }),
      ...(request.query ? { query: request.query } : {}),
      // PocketBase takes the bare token, without `Bearer`.
      ...(request.token ? { headers: { authorization: request.token } } : {}),
      ...(request.signal ? { signal: request.signal } : {})
    });
    let body: unknown;
    let parsed = true;
    try {
      body = JSON.parse(result.text);
    } catch {
      parsed = false;
    }
    if (result.status < 200 || result.status >= 300) throw refused(operation, result, body);
    if (!parsed) {
      throw new BeszelError({
        kind: 'invalid_response',
        message: `Beszel answered ${operation} with something that is not JSON`,
        status: result.status,
        operation,
        detail: { notEnvelope: true }
      });
    }
    return body;
  }

  async function login(request: RequestOptions): Promise<string> {
    const operation = 'auth.login';
    session = null;
    // PocketBase calls the login field `identity`.
    const body = await call(operation, BESZEL_PATHS.login, { json: { identity: email, password }, ...request });
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new BeszelError({ kind: 'invalid_response', message: 'Beszel accepted the login but returned no token', operation });
    }
    const { token } = parsed.data;
    const expiry = tokenExpiry(token);
    session = { token, renewAt: expiry === null ? now() + OPAQUE_TOKEN_MS : expiry - EXPIRY_MARGIN_MS };
    return token;
  }

  /**
   * PocketBase treats an expired token as no token, and a guest sees an empty list rather
   * than an error. So a token is renewed before it expires, not after a refusal. A 401 still
   * triggers one fresh login; a second refusal is final.
   */
  async function authenticated<T>(request: RequestOptions, run: (token: string) => Promise<T>): Promise<T> {
    const token = session !== null && now() < session.renewAt ? session.token : await login(request);
    try {
      return await run(token);
    } catch (error) {
      if (!(error instanceof BeszelError) || error.kind !== 'unauthorized') throw error;
      return await run(await login(request));
    }
  }

  return {
    async health(request = {}) {
      const operation = 'health.get';
      const result = await http.request({ operation, path: BESZEL_PATHS.health, ...(request.signal ? { signal: request.signal } : {}) });
      let body: unknown;
      try {
        body = JSON.parse(result.text);
      } catch {
        // Not PocketBase: a proxy page, or a refusal too large to read.
      }
      if (result.status < 200 || result.status >= 300) throw refused(operation, result, body);
      const parsed = healthSchema.safeParse(body);
      if (!parsed.success) {
        throw new BeszelError({
          kind: 'invalid_response',
          message: 'Beszel answered health.get with something that is not PocketBase',
          status: result.status,
          operation,
          detail: { notEnvelope: true }
        });
      }
      return { httpStatus: result.status, message: parsed.data.message ?? null };
    },

    async listSystems(request = {}) {
      const operation = 'systems.list';
      return authenticated(request, async (token) => {
        const systems: BeszelSystem[] = [];
        const seen = new Set<string>();
        let index = 0;
        for (let page = 1; page <= BESZEL_MAX_PAGES; page += 1) {
          const body = await call(operation, BESZEL_PATHS.systems, {
            token,
            query: { page, perPage: BESZEL_PAGE_SIZE, filter: request.filter },
            ...(request.signal ? { signal: request.signal } : {})
          });
          const list = listSchema.safeParse(body);
          if (!list.success) {
            throw new BeszelError({ kind: 'invalid_response', message: 'Beszel answered systems.list in an unexpected shape', operation });
          }
          const { items, totalPages } = list.data;
          for (const item of items) {
            const parsed = systemSchema.safeParse(item);
            if (!parsed.success) {
              options.onSkipped?.({ operation, index });
            } else if (!seen.has(parsed.data.id)) {
              // A row that moved between pages is read once.
              seen.add(parsed.data.id);
              const value = parsed.data;
              systems.push({
                id: value.id,
                name: value.name ?? null,
                host: value.host ?? null,
                port: toPort(value.port),
                status: value.status ?? '',
                updated: value.updated ?? null,
                sharedWithCount: value.users?.length ?? 0
              });
            }
            index += 1;
          }
          const done = totalPages === undefined ? items.length < BESZEL_PAGE_SIZE : page >= totalPages;
          if (done || items.length === 0) return systems;
        }
        throw new BeszelError({
          kind: 'invalid_response',
          message: `a Beszel system list did not end within ${BESZEL_MAX_PAGES} pages`,
          operation
        });
      });
    }
  };
}
