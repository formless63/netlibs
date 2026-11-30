import {
  createHttpClient,
  createRateBudget,
  kindFromStatus,
  ProviderError,
  safeProviderText,
  type FetchLike,
  type HttpClient,
  type ProviderErrorOptions,
  type QueryValue,
  type RateBudget
} from '@formless63/provider-http';

import {
  DOCKHAND_CONNECTION_TYPES,
  DOCKHAND_MAX_LABELS,
  listRows,
  parseContainer,
  parseEnvironment,
  parsePendingUpdate,
  parseStack,
  type DockhandContainer,
  type DockhandEnvironment,
  type DockhandEnvironmentInput,
  type DockhandPendingUpdate,
  type DockhandStack
} from './model.ts';

export * from './model.ts';

/** Dockhand-specific reasons a caller can act on. */
export type DockhandErrorCode =
  /** Too many failed logins: Dockhand locks the account out for 5 to 60 seconds. Wait; do not retry sooner. */
  | 'login_locked_out'
  /** The login was accepted but no session cookie came back. */
  | 'no_session_cookie';

export class DockhandError extends ProviderError {
  readonly code: DockhandErrorCode | null;

  constructor(options: Omit<ProviderErrorOptions, 'provider'> & { code?: DockhandErrorCode }) {
    const { code, ...rest } = options;
    super({ ...rest, provider: 'Dockhand' });
    this.code = code ?? null;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

/** The cookie Dockhand's login sets, observed on a running instance (not `session`, as documented). */
export const DOCKHAND_SESSION_COOKIE = 'dockhand_session';
/** Rate-budget tokens a login costs, so failing logins run out locally before Dockhand locks the account. */
export const DOCKHAND_LOGIN_COST = 4;

export interface DockhandOptions {
  /** The Dockhand origin, with or without the trailing `/api`. */
  baseUrl: string;
  /** Omit both when Dockhand runs with authentication disabled. */
  username?: string;
  password?: string;
  fetch?: FetchLike;
  /** Per request. Default 15 000. */
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Default 8 burst, 2 per second. A login costs {@link DOCKHAND_LOGIN_COST}. */
  rateBudget?: RateBudget;
  allowLoopbackHttp?: boolean;
  /**
   * Permit `http:` to these hosts, e.g. a LAN address or a WireGuard name. The password and session
   * cookie then cross that network in clear text.
   */
  allowHttpHost?: (hostname: string) => boolean;
  /** Told about list rows that could not be read and were left out. */
  onSkipped?: (info: { operation: string; index: number }) => void;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface DockhandSession {
  /** False when Dockhand runs without authentication. */
  authenticationEnabled: boolean;
  /** Whether this client holds a session Dockhand accepts. */
  authenticated: boolean;
}

export interface DockhandClient {
  /** Asks Dockhand whether it requires a login, without logging in. */
  probeSession(options?: RequestOptions): Promise<DockhandSession>;
  listEnvironments(options?: RequestOptions): Promise<DockhandEnvironment[]>;
  /** Stopped containers are included unless `includeStopped` is false. */
  listContainers(environmentId: string, options?: RequestOptions & { includeStopped?: boolean }): Promise<DockhandContainer[]>;
  listStacks(environmentId: string, options?: RequestOptions): Promise<DockhandStack[]>;
  /** What Dockhand's last scheduled check recorded. Starts no check and pulls nothing. */
  listPendingUpdates(environmentId: string, options?: RequestOptions): Promise<DockhandPendingUpdate[]>;
  /**
   * WRITE: adds an environment to Dockhand's inventory. Nothing runs on the host. Not idempotent:
   * after an ambiguous failure, list environments before trying again.
   */
  createEnvironment(input: DockhandEnvironmentInput, options?: RequestOptions): Promise<DockhandEnvironment>;
  /**
   * WRITE: changes the given fields of an environment; omitted fields stay as they are. Resolves
   * null when Dockhand applied it but answered without the record.
   */
  updateEnvironment(
    environmentId: string,
    changes: Partial<DockhandEnvironmentInput>,
    options?: RequestOptions
  ): Promise<DockhandEnvironment | null>;
}

const segment = encodeURIComponent;

/** Dockhand's own base URLs end in `/api`; this client adds that itself. */
function withoutApiSuffix(input: string): string {
  try {
    const url = new URL(input);
    if (url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') return input;
    return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/api$/, '')}`;
  } catch {
    return input;
  }
}

/** The session cookie's value from a (possibly comma-joined) `Set-Cookie` header. */
export function readSessionCookie(setCookie: string | null): string | null {
  if (setCookie === null) return null;
  const match = new RegExp(`(?:^|[;,]\\s*)${DOCKHAND_SESSION_COOKIE}=([^;,\\s]+)`).exec(setCookie);
  return match?.[1] ?? null;
}

function checkInput(input: Partial<DockhandEnvironmentInput>, operation: string): void {
  const invalid = (message: string, detail: Record<string, unknown> = {}): never => {
    throw new DockhandError({ kind: 'invalid_input', message, operation, detail });
  };
  if (typeof input !== 'object' || input === null) invalid('the environment fields are missing');
  if (input.connectionType !== undefined && !DOCKHAND_CONNECTION_TYPES.includes(input.connectionType)) {
    invalid(`the Dockhand connection type must be one of ${DOCKHAND_CONNECTION_TYPES.join(', ')}`);
  }
  if (input.labels !== undefined && input.labels.length > DOCKHAND_MAX_LABELS) {
    invalid(`Dockhand allows at most ${DOCKHAND_MAX_LABELS} labels on an environment`, { labelCount: input.labels.length });
  }
}

/**
 * A client for Dockhand's API: reads of environments, containers, stacks and pending updates, and
 * creating or changing environments. It has nothing that starts, stops, removes, deploys or execs.
 */
export function createDockhandClient(options: DockhandOptions): DockhandClient {
  const { username, password } = options;
  const login = username !== undefined || password !== undefined;
  let http: HttpClient;
  const rateBudget =
    options.rateBudget ?? createRateBudget({ provider: 'Dockhand', capacity: 8, refillPerSecond: 2 });
  try {
    if (login && (typeof username !== 'string' || username.trim() === '' || typeof password !== 'string' || password === '')) {
      throw new DockhandError({ kind: 'invalid_input', message: 'Dockhand needs both a username and a password, or neither' });
    }
    http = createHttpClient({
      provider: 'Dockhand',
      baseUrl: withoutApiSuffix(options.baseUrl),
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      ...(options.allowHttpHost ? { allowHttpHost: options.allowHttpHost } : {}),
      headers: { accept: 'application/json' },
      timeoutMs: options.timeoutMs ?? 15_000,
      rateBudget,
      createError: (input) => new DockhandError(input),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof DockhandError)) {
      throw new DockhandError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  /** In memory only. Dockhand expires it after seven days by default. */
  let session: string | null = null;
  let loggingIn: Promise<string> | null = null;
  const secrets = (): string[] => [password ?? '', session ?? ''].filter((s) => s !== '');

  async function call(
    operation: string,
    path: string,
    input: RequestOptions & {
      method?: 'GET' | 'POST' | 'PUT';
      query?: Record<string, QueryValue>;
      json?: unknown;
      cookie?: string | null;
    } = {}
  ): Promise<{ body: unknown; setCookie: string | null }> {
    const result = await http.request({
      operation,
      path: `/api${path}`,
      ...(input.method ? { method: input.method } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.json === undefined ? {} : { json: input.json }),
      ...(input.cookie ? { headers: { cookie: `${DOCKHAND_SESSION_COOKIE}=${input.cookie}` } } : {}),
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
        throw new DockhandError({
          kind: 'invalid_response',
          message: `the Dockhand answer to ${operation} is not JSON`,
          status: result.status,
          operation
        });
      }
      return { body, setCookie: result.header('set-cookie') };
    }
    // Only `error` is kept. `details` has no documented bound and can echo a submitted TLS key.
    const record = typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const raw = record['error'];
    const message = typeof raw === 'string' && raw !== '' ? `: ${safeProviderText(raw, secrets())}` : '';
    const lockedOut = result.status === 429 && operation === 'auth.login';
    throw new DockhandError({
      kind: kindFromStatus(result.status),
      message: `Dockhand refused ${operation} (HTTP ${result.status})${message}`,
      status: result.status,
      operation,
      retryAfterMs: result.retryAfterMs,
      ...(lockedOut ? { code: 'login_locked_out' as const } : {}),
      detail: Object.hasOwn(record, 'details') ? { detailsOmitted: true } : {}
    });
  }

  function logIn(signal: AbortSignal | undefined): Promise<string> {
    loggingIn ??= (async () => {
      try {
        // The extra cost lets a failing login exhaust the local budget before Dockhand's five-attempt lockout.
        await rateBudget.acquire(DOCKHAND_LOGIN_COST - 1, signal ? { signal } : {});
      } catch (cause) {
        if (!(cause instanceof ProviderError)) throw cause;
        throw new DockhandError({
          kind: cause.kind,
          message: cause.message,
          operation: 'auth.login',
          retryAfterMs: cause.retryAfterMs,
          detail: cause.detail
        });
      }
      const { setCookie } = await call('auth.login', '/auth/login', {
        method: 'POST',
        json: { username: username!.trim(), password },
        ...(signal ? { signal } : {})
      });
      const value = readSessionCookie(setCookie);
      if (value === null || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new DockhandError({
          kind: 'invalid_response',
          code: 'no_session_cookie',
          message: 'Dockhand accepted the login but set no session cookie',
          operation: 'auth.login'
        });
      }
      session = value;
      return value;
    })().finally(() => {
      loggingIn = null;
    });
    return loggingIn;
  }

  /**
   * Runs a call with a session, logging in first when needed. A refused session is replaced once:
   * after 401, or after 403 when the session was an older one (Dockhand answers an expired session
   * either way). A 403 straight after a login is a permission refusal, and logging in again would
   * only spend attempts toward the lockout.
   */
  async function authenticated<T>(signal: AbortSignal | undefined, run: (cookie: string | null) => Promise<T>): Promise<T> {
    if (!login) return run(null);
    const cached = session;
    const cookie = cached ?? (await logIn(signal));
    try {
      return await run(cookie);
    } catch (error) {
      if (!(error instanceof DockhandError) || !(error.status === 401 || (error.status === 403 && cached !== null))) {
        throw error;
      }
      if (session === cookie) session = null;
      return await run(session ?? (await logIn(signal)));
    }
  }

  const unreadable = (operation: string): DockhandError =>
    new DockhandError({ kind: 'invalid_response', message: `Dockhand answered ${operation} in an unexpected shape`, operation });

  function rows<T>(operation: string, items: unknown[], parse: (row: unknown) => T | null): T[] {
    return items.flatMap((row, index) => {
      const value = parse(row);
      if (value === null) options.onSkipped?.({ operation, index });
      return value === null ? [] : [value];
    });
  }

  async function list<T>(
    operation: string,
    path: string,
    key: string,
    parse: (row: unknown) => T | null,
    { signal, query }: RequestOptions & { query?: Record<string, QueryValue> }
  ): Promise<T[]> {
    return authenticated(signal, async (cookie) => {
      const { body } = await call(operation, path, { cookie, ...(query ? { query } : {}), ...(signal ? { signal } : {}) });
      const items = listRows(body, key);
      if (items === null) throw unreadable(operation);
      return rows(operation, items, parse);
    });
  }

  function environment(id: string): string {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new DockhandError({ kind: 'invalid_input', message: 'a Dockhand environment id is required' });
    }
    return id.trim();
  }

  return {
    async probeSession({ signal } = {}) {
      try {
        const { body } = await call('auth.session', '/auth/session', { cookie: session, ...(signal ? { signal } : {}) });
        const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
        const enabled = record['authEnabled'];
        const authenticated = record['authenticated'];
        const user = record['user'];
        return {
          // An unreadable answer must not read as "no login needed".
          authenticationEnabled: typeof enabled === 'boolean' ? enabled : true,
          authenticated:
            typeof authenticated === 'boolean' ? authenticated : user !== undefined && user !== null
        };
      } catch (error) {
        if (error instanceof DockhandError && error.status === 401) {
          return { authenticationEnabled: true, authenticated: false };
        }
        throw error;
      }
    },

    listEnvironments: (request = {}) => list('environments.list', '/environments', 'environments', parseEnvironment, request),

    listContainers: async (id, { includeStopped = true, ...request } = {}) => {
      const env = environment(id);
      return list('containers.list', '/containers', 'containers', (row) => parseContainer(row, env), {
        ...request,
        query: { env, all: includeStopped }
      });
    },

    listStacks: async (id, request = {}) => {
      const env = environment(id);
      return list('stacks.list', '/stacks', 'stacks', (row) => parseStack(row, env), { ...request, query: { env } });
    },

    async listPendingUpdates(id, { signal } = {}) {
      const env = environment(id);
      const operation = 'containers.pendingUpdates';
      return authenticated(signal, async (cookie) => {
        const { body } = await call(operation, '/containers/pending-updates', {
          cookie,
          query: { env },
          ...(signal ? { signal } : {})
        });
        const items = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['pendingUpdates'] : undefined;
        if (!Array.isArray(items)) throw unreadable(operation);
        return rows(operation, items as unknown[], (row) => parsePendingUpdate(row, env));
      });
    },

    async createEnvironment(input, { signal } = {}) {
      const operation = 'environments.create';
      checkInput(input, operation);
      if (typeof input.name !== 'string' || input.name.trim() === '') {
        throw new DockhandError({ kind: 'invalid_input', message: 'an environment name is required', operation });
      }
      return authenticated(signal, async (cookie) => {
        const { body } = await call(operation, '/environments', { method: 'POST', json: input, cookie, ...(signal ? { signal } : {}) });
        const created = parseEnvironment(body);
        // The environment was created; only the confirmation could not be read.
        if (created === null) throw unreadable(operation);
        return created;
      });
    },

    async updateEnvironment(id, changes, { signal } = {}) {
      const operation = 'environments.update';
      const env = environment(id);
      checkInput(changes, operation);
      return authenticated(signal, async (cookie) => {
        const { body } = await call(operation, `/environments/${segment(env)}`, {
          method: 'PUT',
          json: changes,
          cookie,
          ...(signal ? { signal } : {})
        });
        return parseEnvironment(body);
      });
    }
  };
}
