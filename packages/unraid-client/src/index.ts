import {
  assertHeaderSafe,
  createHttpClient,
  createRateBudget,
  kindFromStatus,
  ProviderError,
  type FetchLike,
  type HttpClient,
  type ProviderErrorKind,
  type ProviderErrorOptions,
  type RateBudget
} from '@formless63/provider-http';
import type { z } from 'zod';

import {
  arraySchema,
  containersSchema,
  hostSchema,
  toArray,
  toContainers,
  toHost,
  type UnraidArray,
  type UnraidContainer,
  type UnraidHost
} from './model.ts';
import { UNRAID_GRAPHQL_PATH, UNRAID_QUERIES } from './queries.ts';

export * from './model.ts';
export * from './queries.ts';

export class UnraidError extends ProviderError {
  constructor(options: Omit<ProviderErrorOptions, 'provider'>) {
    super({ ...options, provider: 'Unraid' });
  }
}

/** A GraphQL error, reduced to a known code and the known field names of its path. */
export interface UnraidGraphqlIssue {
  code: string | null;
  path: string[];
}

/** Data, with the GraphQL errors that came beside it (fields Unraid could not resolve). */
export interface UnraidReadResult<T> {
  value: T;
  issues: UnraidGraphqlIssue[];
}

export interface UnraidOptions {
  /** The server's origin, e.g. `https://tower.example.com`; a trailing `/graphql` is accepted. */
  baseUrl: string;
  /** An Unraid API key. A key with only read permissions is enough. */
  apiKey: string;
  /**
   * The request function. To trust a private CA, pass a fetch that uses it (in Node, an undici
   * `Agent` with `connect: { ca }`). Never one that turns verification off.
   */
  fetch?: FetchLike;
  /** Default 15 000. */
  timeoutMs?: number;
  /** Default 1 MiB. */
  maxResponseBytes?: number;
  /** The most disks or containers a read accepts. Default 500. */
  maxItems?: number;
  /** Default 5 burst, 1 per second. */
  rateBudget?: RateBudget;
  /** For local mocks only: the API key is a server credential. */
  allowLoopbackHttp?: boolean;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

export interface UnraidClient {
  readHost(options?: RequestOptions): Promise<UnraidReadResult<UnraidHost>>;
  readArray(options?: RequestOptions): Promise<UnraidReadResult<UnraidArray>>;
  listContainers(options?: RequestOptions): Promise<UnraidReadResult<UnraidContainer[]>>;
}

const SAFE_CODES = new Set(['UNAUTHENTICATED', 'FORBIDDEN', 'BAD_USER_INPUT', 'GRAPHQL_VALIDATION_FAILED', 'INTERNAL_SERVER_ERROR']);

/** Field names the queries use. Any other path segment could be provider data, and is dropped. */
const SAFE_FIELDS = new Set(
  Object.values(UNRAID_QUERIES)
    .join(' ')
    .match(/[A-Za-z]+/g)!
    .filter((word) => word !== 'query' && !word.startsWith('Unraid'))
);

export function summarizeGraphqlIssues(errors: readonly unknown[]): UnraidGraphqlIssue[] {
  return errors.slice(0, 64).map((error) => {
    const record = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
    const extensions = record['extensions'];
    const code = typeof extensions === 'object' && extensions !== null ? (extensions as Record<string, unknown>)['code'] : null;
    const path = Array.isArray(record['path']) ? (record['path'] as unknown[]) : [];
    return {
      code: typeof code === 'string' && SAFE_CODES.has(code) ? code : null,
      path: path.slice(0, 16).flatMap((segment) => {
        if (typeof segment === 'number') return Number.isInteger(segment) && segment >= 0 && segment <= 5_000 ? [String(segment)] : [];
        return typeof segment === 'string' && SAFE_FIELDS.has(segment) ? [segment] : [];
      })
    };
  });
}

/** Classifies a read that returned no usable data by its GraphQL codes. */
export function unraidIssueKind(issues: readonly UnraidGraphqlIssue[]): ProviderErrorKind {
  const codes = new Set(issues.map((issue) => issue.code));
  if (codes.has('UNAUTHENTICATED')) return 'unauthorized';
  if (codes.has('FORBIDDEN')) return 'forbidden';
  if (codes.has('BAD_USER_INPUT') || codes.has('GRAPHQL_VALIDATION_FAILED')) return 'invalid_request';
  if (codes.has('INTERNAL_SERVER_ERROR')) return 'unavailable';
  return 'invalid_response';
}

function issueDetail(issues: readonly UnraidGraphqlIssue[]): Record<string, unknown> {
  return {
    graphqlErrorCount: issues.length,
    graphqlErrorCodes: [...new Set(issues.flatMap((issue) => (issue.code ? [issue.code] : [])))],
    graphqlErrorPaths: issues.map((issue) => issue.path).filter((path) => path.length > 0)
  };
}

/** True when this Node process has turned certificate checks off for every connection. */
function tlsVerificationDisabled(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.['NODE_TLS_REJECT_UNAUTHORIZED'] === '0';
}

/**
 * A read-only client for the Unraid API (GraphQL). It sends queries only, never mutations,
 * and never weakens TLS verification.
 */
export function createUnraidClient(options: UnraidOptions): UnraidClient {
  const maxItems = options.maxItems ?? 500;
  if (!Number.isSafeInteger(maxItems) || maxItems <= 0) {
    throw new UnraidError({ kind: 'invalid_input', message: 'the Unraid item limit must be a positive integer' });
  }
  let http: HttpClient;
  try {
    const apiKey = assertHeaderSafe('Unraid', 'API key', options.apiKey);
    let baseUrl = options.baseUrl;
    try {
      const url = new URL(baseUrl);
      url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/graphql$/, '');
      baseUrl = url.toString();
    } catch {
      // Reported by createHttpClient.
    }
    http = createHttpClient({
      provider: 'Unraid',
      baseUrl,
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      headers: { accept: 'application/graphql-response+json, application/json', 'x-api-key': apiKey },
      secrets: [apiKey],
      timeoutMs: options.timeoutMs ?? 15_000,
      maxResponseBytes: options.maxResponseBytes ?? 1_048_576,
      rateBudget: options.rateBudget ?? createRateBudget({ provider: 'Unraid', capacity: 5, refillPerSecond: 1 }),
      createError: (input) => new UnraidError(input),
      ...(options.fetch ? { fetch: options.fetch } : {})
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof UnraidError)) {
      throw new UnraidError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  async function read<T, V>(
    operation: keyof typeof UNRAID_QUERIES,
    schema: z.ZodType<T>,
    convert: (data: T) => V,
    count: (data: T) => number,
    request: RequestOptions
  ): Promise<UnraidReadResult<V>> {
    if (tlsVerificationDisabled()) {
      throw new UnraidError({
        kind: 'invalid_input',
        message: 'TLS certificate verification is turned off in this process (NODE_TLS_REJECT_UNAUTHORIZED=0); the API key is not sent',
        operation
      });
    }
    const result = await http.request({
      operation,
      method: 'POST',
      path: UNRAID_GRAPHQL_PATH,
      json: { query: UNRAID_QUERIES[operation] },
      ...(request.signal ? { signal: request.signal } : {})
    });
    let body: unknown = null;
    try {
      body = JSON.parse(result.text);
    } catch {
      // Judged below.
    }
    const envelope = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : null) as
      | { data?: unknown; errors?: unknown }
      | null;
    const issues = summarizeGraphqlIssues(Array.isArray(envelope?.errors) ? envelope.errors : []);
    const ok = result.status >= 200 && result.status < 300;
    if (!ok) {
      const redirect = result.status >= 300 && result.status < 400;
      throw new UnraidError({
        kind: issues.length > 0 ? unraidIssueKind(issues) : kindFromStatus(result.status),
        message: redirect
          ? `Unraid answered ${operation} with a redirect (HTTP ${result.status}), which is not followed`
          : `Unraid refused ${operation} (HTTP ${result.status})`,
        status: result.status,
        operation,
        retryAfterMs: result.retryAfterMs,
        detail: { ...(redirect ? { redirectRefused: true } : {}), ...(issues.length > 0 ? issueDetail(issues) : {}) }
      });
    }
    if (envelope === null) {
      throw new UnraidError({
        kind: 'invalid_response',
        message: `Unraid answered ${operation} with something that is not a GraphQL response`,
        status: result.status,
        operation
      });
    }
    const parsed = schema.safeParse(envelope.data);
    if (!parsed.success) {
      throw new UnraidError({
        kind: issues.length > 0 ? unraidIssueKind(issues) : 'invalid_response',
        message:
          issues.length > 0
            ? `Unraid returned no usable data for ${operation} (${issues.length} GraphQL error${issues.length === 1 ? '' : 's'})`
            : `Unraid answered ${operation} in an unexpected shape`,
        status: result.status,
        operation,
        detail: issueDetail(issues)
      });
    }
    const items = count(parsed.data);
    if (items > maxItems) {
      throw new UnraidError({
        kind: 'invalid_response',
        message: `Unraid answered ${operation} with ${items} items, over the limit of ${maxItems}`,
        status: result.status,
        operation,
        detail: { maxItems, receivedItems: items }
      });
    }
    return { value: convert(parsed.data), issues };
  }

  return {
    readHost: (request = {}) => read('host.read', hostSchema, toHost, () => 0, request),
    readArray: (request = {}) =>
      read('array.read', arraySchema, toArray, ({ array }) => array.parities.length + array.disks.length + array.caches.length, request),
    listContainers: (request = {}) =>
      read('containers.list', containersSchema, toContainers, ({ docker }) => docker.containers.length, request)
  };
}
