import {
  createHttpClient,
  kindFromStatus,
  ProviderError,
  safeProviderText,
  type FetchLike,
  type HttpResult,
  type QueryValue,
  type RateBudget
} from '@formless63/provider-http';
import type { z } from 'zod';

import { EbayError, invalidResponse, PROVIDER, type EbayErrorCode } from './errors.ts';

/** Marks a request whose (JSON-encoded) body is really a form or an XML document. Never leaves this package. */
const BODY_HEADER = 'x-ebay-client-body';

/** RFC 6749 error codes that mean the credential or grant is unusable, whatever the HTTP status. */
const OAUTH_AUTH_ERRORS = new Set(['invalid_client', 'invalid_grant', 'unauthorized_client', 'access_denied']);

/** Browse "item not found". */
const ITEM_NOT_FOUND = 11001;

export interface TransportOptions {
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  maxResponseBytes?: number;
  rateBudget: RateBudget;
}

export interface SendInput {
  operation: string;
  method?: 'GET' | 'POST';
  path: string;
  query?: Record<string, QueryValue>;
  headers?: Record<string, string>;
  /** Sent `application/x-www-form-urlencoded`. */
  form?: Record<string, string>;
  json?: unknown;
  /** Sent `text/xml`. */
  xml?: string;
  signal?: AbortSignal | undefined;
}

export interface Transport {
  readonly maxResponseBytes: number;
  /** A keyset credential, stripped from every error for the client's life. */
  addKeysetSecret(value: string): void;
  /** The current application token, stripped from every error; only the last two are kept. */
  rememberAppToken(value: string): void;
  /** How many credentials are held for redaction: bounded, whatever the client's lifetime. */
  secretCount(): number;
  /** Provider text made safe; `extra` names the credentials of the call at hand (a user's tokens). */
  safeText(text: string, extra?: readonly string[], maxLength?: number): string;
  send(input: SendInput): Promise<HttpResult>;
  /** A REST or OAuth refusal as an `EbayError`. */
  refusal(result: HttpResult, operation: string, extra?: readonly string[]): EbayError;
  /** Parses a 2xx JSON answer with `schema`, or throws. Non-2xx answers become `refusal`. */
  json<T extends z.ZodType>(result: HttpResult, operation: string, schema: T, extra?: readonly string[]): z.output<T>;
}

/** Application tokens kept for redaction: the current one and the one before it. */
const APP_TOKENS_KEPT = 2;

export function createTransport(options: TransportOptions): Transport {
  const userFetch: FetchLike = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const fetch: FetchLike = (url, init) => {
    const mode = init.headers[BODY_HEADER];
    if (mode === undefined) return userFetch(url, init);
    const { [BODY_HEADER]: _marker, 'content-type': _type, ...headers } = init.headers;
    const decoded = JSON.parse(init.body ?? 'null') as unknown;
    const body =
      mode === 'form'
        ? new URLSearchParams(decoded as Record<string, string>).toString()
        : (decoded as string);
    return userFetch(url, {
      ...init,
      headers: {
        ...headers,
        'content-type': mode === 'form' ? 'application/x-www-form-urlencoded' : 'text/xml; charset=utf-8'
      },
      body
    });
  };
  const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
  // Redaction is scoped: keyset credentials and recent application tokens here, a user's tokens passed
  // per call by that user's client. Nothing accumulates across users or token renewals.
  const keyset = new Set<string>();
  const appTokens: string[] = [];
  const safeText = (text: string, extra: readonly string[] = [], maxLength?: number): string =>
    safeProviderText(text, [...keyset, ...appTokens, ...extra], maxLength);

  let http;
  try {
    http = createHttpClient({
      provider: PROVIDER,
      baseUrl: options.baseUrl,
      fetch,
      rateBudget: options.rateBudget,
      maxResponseBytes,
      createError: (input) => new EbayError(input),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
    });
  } catch (error) {
    if (error instanceof ProviderError && !(error instanceof EbayError)) {
      throw new EbayError({ kind: error.kind, message: error.message });
    }
    throw error;
  }

  const refusal: Transport['refusal'] = (result, operation, extra = []) => {
    let body: unknown = null;
    try {
      body = result.text === '' ? null : JSON.parse(result.text);
    } catch {
      body = null;
    }
    const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    let kind = kindFromStatus(result.status);
    let providerCode: string | null = null;
    let text = '';
    const errors = Array.isArray(record['errors']) ? (record['errors'] as unknown[]) : [];
    const first = typeof errors[0] === 'object' && errors[0] !== null ? (errors[0] as Record<string, unknown>) : null;
    let errorCode: EbayErrorCode | undefined;
    if (first) {
      const errorId = first['errorId'];
      if (typeof errorId === 'number' && Number.isSafeInteger(errorId)) {
        providerCode = String(errorId);
        if (errorId === ITEM_NOT_FOUND) kind = 'not_found';
      }
      const message = first['message'];
      if (typeof message === 'string') text = message;
    } else if (typeof record['error'] === 'string') {
      providerCode = safeText(record['error'], extra, 64);
      if (OAUTH_AUTH_ERRORS.has(record['error'])) kind = 'unauthorized';
      if (record['error'] === 'invalid_grant' && operation === 'oauth.refresh') errorCode = 'consent_required';
      const description = record['error_description'];
      text = typeof description === 'string' ? description : record['error'];
    }
    const detail = text === '' ? '' : `: ${safeText(text, extra)}`;
    return new EbayError({
      kind,
      message: `eBay refused ${operation} (HTTP ${result.status})${detail}`,
      status: result.status,
      operation,
      providerCode,
      retryAfterMs: result.retryAfterMs,
      ...(errorCode ? { code: errorCode } : {})
    });
  };

  return {
    maxResponseBytes,
    addKeysetSecret(value) {
      if (value !== '') keyset.add(value);
    },
    rememberAppToken(value) {
      if (value === '' || appTokens.includes(value)) return;
      appTokens.push(value);
      if (appTokens.length > APP_TOKENS_KEPT) appTokens.shift();
    },
    secretCount: () => keyset.size + appTokens.length,
    safeText,
    send(input) {
      const marker = input.form ? 'form' : input.xml !== undefined ? 'xml' : null;
      return http.request({
        operation: input.operation,
        method: input.method ?? (marker ? 'POST' : 'GET'),
        path: input.path,
        headers: { accept: 'application/json', ...input.headers, ...(marker ? { [BODY_HEADER]: marker } : {}) },
        ...(input.query ? { query: input.query } : {}),
        ...(input.form
          ? { json: input.form }
          : input.xml !== undefined
            ? { json: input.xml }
            : input.json !== undefined
              ? { json: input.json }
              : {}),
        ...(input.signal ? { signal: input.signal } : {})
      });
    },
    refusal,
    json(result, operation, schema, extra = []) {
      if (result.status < 200 || result.status >= 300) throw refusal(result, operation, extra);
      let body: unknown;
      try {
        body = JSON.parse(result.text);
      } catch {
        throw invalidResponse(operation, `the eBay answer to ${operation} is not JSON`, result.status);
      }
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw invalidResponse(operation, `the eBay answer to ${operation} has an unexpected shape`, result.status);
      }
      return parsed.data;
    }
  };
}
