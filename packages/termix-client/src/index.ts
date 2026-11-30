import {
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

import { listRows, parseHost, parseSession, type TermixHost, type TermixSession } from './model.ts';

export * from './model.ts';

/** Termix-specific reasons a caller can act on. */
export type TermixErrorCode =
  /** Termix answered the login with 403: password login is turned off (SSO only). A new password will not help. */
  | 'password_login_disabled'
  /** The login was accepted, but neither its answer nor `/users/me/token` held a token. */
  | 'no_token';

export class TermixError extends ProviderError {
  readonly code: TermixErrorCode | null;

  constructor(options: Omit<ProviderErrorOptions, 'provider'> & { code?: TermixErrorCode }) {
    const { code, ...rest } = options;
    super({ ...rest, provider: 'Termix' });
    this.code = code ?? null;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

/** Rate-budget tokens a login costs. */
export const TERMIX_LOGIN_COST = 2;

export interface TermixOptions {
  /** The single origin Termix is served from (its services behind one port). */
  baseUrl: string;
  username: string;
  password: string;
  fetch?: FetchLike;
  /** Per request. Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default 8 burst, 2 per second. A login costs {@link TERMIX_LOGIN_COST}. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /** Permit `http:` to these hosts. The password and token then cross that network in clear text. */
  allowHttpHost?: (hostname: string) => boolean;
  /** Told about list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface TermixProbe {
  authenticated: boolean;
  /**
   * The status Termix refused the credential with: 401 for a wrong password, 403 when password login is
   * disabled. Null when authenticated.
   */
  rejectedStatus: number | null;
}

export interface TermixClient {
  /** Logs in if needed and reads `/users/me`. Rejects unless the credential was refused. */
  probe(options?: RequestOptions): Promise<TermixProbe>;
  /** SSH hosts, each merged with its entry in Termix's status map. */
  listHosts(options?: RequestOptions): Promise<TermixHost[]>;
  listSessions(options?: RequestOptions): Promise<TermixSession[]>;
}

/** `name=value` pairs from a (possibly comma-joined) `Set-Cookie` header, as a `Cookie` header. */
export function cookieHeader(setCookie: string | null): string | null {
  if (setCookie === null) return null;
  const pairs = setCookie
    .split(/,\s*(?=[^;,=\s]+=)/)
    .map((cookie) => cookie.split(';')[0]!.trim())
    .filter((pair) => /^[^=\s;,]+=[^\s;,]*$/.test(pair));
  return pairs.length === 0 ? null : pairs.join('; ');
}

const tokenOf = (body: unknown): string | null => {
  const token = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['token'] : undefined;
  return typeof token === 'string' && /^[\x21-\x7e]+$/.test(token) ? token : null;
};

/**
 * A read-only client for Termix: SSH hosts with their status, active sessions, and an identity probe.
 * The only request that is not a GET is the login. It has nothing that opens a terminal, runs a command,
 * or changes hosts, credentials, tunnels, files, containers or services.
 */
export function createTermixClient(options: TermixOptions): TermixClient {
  const { username, password } = options;
  const rateBudget = options.rateBudget ?? createRateBudget({ provider: 'Termix', capacity: 8, refillPerSecond: 2 });
  let http: HttpClient;
  try {
    if (typeof username !== 'string' || username.trim() === '' || typeof password !== 'string' || password === '') {
      throw new TermixError({ kind: 'invalid_input', message: 'Termix needs a username and a password' });
    }
    http = createHttpClient({
      provider: 'Termix',
      baseUrl: options.baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: 'application/json' },
      timeoutMs: options.timeoutMs ?? 15_000,
      rateBudget,
      createError: (input) => new TermixError(input),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof TermixError)) {
      throw new TermixError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  /** In memory only. */
  let token: string | null = null;
  let loginCookie: string | null = null;
  let loggingIn: Promise<string> | null = null;
  const secrets = (): string[] => {
    const values = [password, token ?? ''];
    // Cookie values are redacted only when long enough not to match ordinary words.
    for (const pair of loginCookie?.split('; ') ?? []) values.push(pair, pair.slice(pair.indexOf('=') + 1));
    return values.filter((value, index) => (index < 2 ? value !== '' : value.length >= 8));
  };

  async function call(
    operation: string,
    path: string,
    input: RequestOptions & { json?: unknown; headers?: Record<string, string> }
  ): Promise<{ body: unknown; setCookie: string | null }> {
    const result = await http.request({
      operation,
      path,
      ...(input.json === undefined ? {} : { method: 'POST', json: input.json }),
      ...(input.headers ? { headers: input.headers } : {}),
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
        throw new TermixError({
          kind: 'invalid_response',
          message: `the Termix answer to ${operation} is not JSON`,
          status: result.status,
          operation
        });
      }
      return { body, setCookie: result.header('set-cookie') };
    }
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const raw = typeof record['message'] === 'string' ? record['message'] : record['error'];
    const message = typeof raw === 'string' && raw !== '' ? `: ${safeProviderText(raw, secrets())}` : '';
    throw new TermixError({
      kind: kindFromStatus(result.status),
      message: `Termix refused ${operation} (HTTP ${result.status})${message}`,
      status: result.status,
      operation,
      retryAfterMs: result.retryAfterMs,
      ...(operation === 'auth.login' && result.status === 403 ? { code: 'password_login_disabled' as const } : {})
    });
  }

  /**
   * Logs in and returns a JWT: from the login answer when it carries one, otherwise from
   * `/users/me/token` with the session cookie the login set.
   */
  function logIn(signal: AbortSignal | undefined): Promise<string> {
    loggingIn ??= (async () => {
      try {
        await rateBudget.acquire(TERMIX_LOGIN_COST - 1, signal ? { signal } : {});
      } catch (cause) {
        if (!(cause instanceof ProviderError)) throw cause;
        throw new TermixError({ kind: cause.kind, message: cause.message, operation: 'auth.login', retryAfterMs: cause.retryAfterMs, detail: cause.detail });
      }
      const login = await call('auth.login', '/users/login', {
        json: { username: username.trim(), password },
        ...(signal ? { signal } : {})
      });
      loginCookie = cookieHeader(login.setCookie);
      let value = tokenOf(login.body);
      if (value === null && loginCookie !== null) {
        const me = await call('auth.meToken', '/users/me/token', {
          headers: { cookie: loginCookie },
          ...(signal ? { signal } : {})
        });
        value = tokenOf(me.body);
      }
      if (value === null) {
        throw new TermixError({
          kind: 'invalid_response',
          code: 'no_token',
          message: 'Termix accepted the login but returned no token',
          operation: 'auth.login'
        });
      }
      token = value;
      return value;
    })().finally(() => {
      loggingIn = null;
    });
    return loggingIn;
  }

  /**
   * Runs a call with a token, logging in first when needed. A refused token is replaced once: after
   * 401, or after 403 when the token was an older one. A 403 straight after a login is a permission
   * refusal, which a new login would not fix.
   */
  async function authenticated<T>(signal: AbortSignal | undefined, run: (headers: Record<string, string>) => Promise<T>): Promise<T> {
    const cached = token;
    const current = cached ?? (await logIn(signal));
    try {
      return await run({ authorization: `Bearer ${current}` });
    } catch (error) {
      if (!(error instanceof TermixError) || !(error.status === 401 || (error.status === 403 && cached !== null))) throw error;
      if (token === current) token = null;
      return await run({ authorization: `Bearer ${token ?? (await logIn(signal))}` });
    }
  }

  const unreadable = (operation: string): TermixError =>
    new TermixError({ kind: 'invalid_response', message: `Termix answered ${operation} in an unexpected shape`, operation });

  function rows<T>(operation: string, items: unknown[], parse: (row: unknown) => T | null): T[] {
    return items.flatMap((row, index) => {
      const value = parse(row);
      if (value === null) options.onSkipped?.({ operation, index });
      return value === null ? [] : [value];
    });
  }

  const get = (operation: string, path: string, headers: Record<string, string>, signal: AbortSignal | undefined) =>
    call(operation, path, { headers, ...(signal ? { signal } : {}) }).then((result) => result.body);

  return {
    async probe({ signal } = {}) {
      try {
        await authenticated(signal, (headers) => get('auth.me', '/users/me', headers, signal));
        return { authenticated: true, rejectedStatus: null };
      } catch (error) {
        if (error instanceof TermixError && (error.kind === 'unauthorized' || error.kind === 'forbidden')) {
          return { authenticated: false, rejectedStatus: error.status };
        }
        throw error;
      }
    },

    async listHosts({ signal } = {}) {
      return authenticated(signal, async (headers) => {
        const hosts = await get('hosts.list', '/host/db/host', headers, signal);
        const status = await get('hosts.status', '/status', headers, signal);
        const items = listRows(hosts, ['hosts', 'data', 'items']);
        if (items === null) throw unreadable('hosts.list');
        // Documented as a map of host id to status entry. Anything else leaves every host's status unknown.
        const map = typeof status === 'object' && status !== null && !Array.isArray(status) ? (status as Record<string, unknown>) : {};
        return rows('hosts.list', items, (row) => parseHost(row, map));
      });
    },

    async listSessions({ signal } = {}) {
      return authenticated(signal, async (headers) => {
        const body = await get('sessions.list', '/open-tabs/active-sessions', headers, signal);
        const items = listRows(body, ['sessions', 'data', 'items']);
        if (items === null) throw unreadable('sessions.list');
        return rows('sessions.list', items, parseSession);
      });
    }
  };
}
