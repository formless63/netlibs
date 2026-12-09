import { z } from 'zod';

import { EbayError, invalidInput } from './errors.ts';

export type EbayEnvironment = 'production' | 'sandbox';
export const EBAY_ENVIRONMENTS: readonly EbayEnvironment[] = ['production', 'sandbox'];

/** The scope every keyset has. Enough for Browse (application token) and the Trading reads. */
export const EBAY_SCOPE_BASE = 'https://api.ebay.com/oauth/api_scope';
/** Read-only Sell Fulfillment: a seller's orders and shipments. */
export const EBAY_SCOPE_SELL_FULFILLMENT_READONLY = 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly';

/** Refresh a user access token this long before it expires. */
export const DEFAULT_REFRESH_SKEW_MS = 5 * 60_000;

/** The authorize (consent) page origin for an environment. */
export function ebayAuthOrigin(environment: EbayEnvironment): string {
  return environment === 'sandbox' ? 'https://auth.sandbox.ebay.com' : 'https://auth.ebay.com';
}

/** The API origin (REST, the OAuth token endpoint and the Trading API) for an environment. */
export function ebayApiOrigin(environment: EbayEnvironment): string {
  return environment === 'sandbox' ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
}

export const EBAY_TOKEN_PATH = '/identity/v1/oauth2/token';

/**
 * A user's OAuth token, owned and stored by the caller. Times are absolute ISO 8601 instants, because a
 * relative `expires_in` means nothing once the token has been stored and read back.
 */
export interface EbayUserToken {
  accessToken: string;
  /** When the access token stops working. */
  accessTokenExpiresAt: string;
  refreshToken: string;
  /** When the refresh token stops working; null when eBay did not say. */
  refreshTokenExpiresAt: string | null;
  /** The scopes the user consented to. Refreshes ask for exactly these. */
  scopes: string[];
}

const instant = z.string().refine((value) => !Number.isNaN(Date.parse(value)));
const tokenText = z.string().min(1).max(8192).regex(/^[^\s\u0000-\u001f\u007f]+$/);

const userTokenSchema = z.strictObject({
  accessToken: tokenText,
  accessTokenExpiresAt: instant,
  refreshToken: tokenText,
  refreshTokenExpiresAt: instant.nullable(),
  scopes: z.array(z.string().min(1)).min(1)
});

/**
 * Validates a token read back from storage. Failures name the bad fields, never their values.
 */
export function parseEbayUserToken(input: unknown): EbayUserToken {
  const result = userTokenSchema.safeParse(input);
  if (!result.success) {
    throw invalidInput('the eBay user token is malformed', {
      fields: [...new Set(result.error.issues.map((issue) => issue.path.join('.') || '(root)'))]
    });
  }
  return result.data;
}

/** True when the access token is expired or will be within `skewMs`. */
export function userTokenNeedsRefresh(
  token: EbayUserToken,
  options: { now?: number; skewMs?: number } = {}
): boolean {
  const now = options.now ?? Date.now();
  return Date.parse(token.accessTokenExpiresAt) - (options.skewMs ?? DEFAULT_REFRESH_SKEW_MS) <= now;
}

/** True when the refresh token is known to have expired: only a new consent helps then. */
export function refreshTokenExpired(token: EbayUserToken, now: number = Date.now()): boolean {
  return token.refreshTokenExpiresAt !== null && Date.parse(token.refreshTokenExpiresAt) <= now;
}

/** When a stored token should be refreshed ahead of use, for a caller that schedules refreshes. */
export function tokenRefreshAt(token: EbayUserToken, skewMs: number = DEFAULT_REFRESH_SKEW_MS): Date {
  return new Date(Date.parse(token.accessTokenExpiresAt) - skewMs);
}

/** eBay's token endpoint answer. Unknown fields are ignored. */
export const tokenResponseSchema = z.object({
  access_token: tokenText,
  expires_in: z.number().int().positive().max(10 * 365 * 86_400),
  token_type: z.string().optional(),
  refresh_token: tokenText.optional(),
  refresh_token_expires_in: z.number().int().positive().max(20 * 365 * 86_400).optional()
});

export type TokenResponse = z.infer<typeof tokenResponseSchema>;

/**
 * A token response as a user token. A refresh answer carries no refresh token, so the previous one
 * (and its expiry) carries forward.
 */
export function userTokenFromResponse(
  response: TokenResponse,
  options: { now: number; scopes: readonly string[]; previous?: Pick<EbayUserToken, 'refreshToken' | 'refreshTokenExpiresAt'> }
): EbayUserToken {
  const refreshToken = response.refresh_token ?? options.previous?.refreshToken;
  if (refreshToken === undefined) {
    throw new EbayError({
      kind: 'invalid_response',
      message: 'eBay answered the authorization code exchange without a refresh token',
      operation: 'oauth.exchangeCode'
    });
  }
  const at = (seconds: number): string => new Date(options.now + seconds * 1000).toISOString();
  return {
    accessToken: response.access_token,
    accessTokenExpiresAt: at(response.expires_in),
    refreshToken,
    refreshTokenExpiresAt:
      response.refresh_token_expires_in !== undefined
        ? at(response.refresh_token_expires_in)
        : (options.previous?.refreshTokenExpiresAt ?? null),
    scopes: [...options.scopes]
  };
}

export function checkScopes(scopes: readonly string[] | undefined, fallback: readonly string[]): string[] {
  const list = [...(scopes ?? fallback)];
  if (list.length === 0) throw invalidInput('eBay consent needs at least one scope');
  for (const scope of list) {
    if (!/^https:\/\/api\.ebay\.com\/oauth\/api_scope(\/[\w.]+)?$/.test(scope)) {
      throw invalidInput('an eBay OAuth scope is malformed');
    }
  }
  return list;
}

export interface ConsentUrlInput {
  /** CSRF value; see `createConsentState`. Required. */
  state: string;
  /** Default: the base scope only. */
  scopes?: readonly string[];
  /** `login` forces eBay to ask for a sign-in even when the browser has a session. */
  prompt?: 'login';
  /** Localizes eBay's consent page, e.g. `en-US`. */
  locale?: string;
}

/**
 * The authorize URL a user opens to grant consent. `redirect_uri` is the keyset's RuName ("eBay
 * Redirect URL name"), not a URL: eBay resolves it to the callback configured in the developer portal.
 */
export function buildConsentUrl(
  config: { environment: EbayEnvironment; clientId: string; ruName: string | null },
  input: ConsentUrlInput
): string {
  if (config.ruName === null) throw invalidInput('eBay consent needs the keyset RuName (ruName option)');
  if (typeof input.state !== 'string' || input.state === '' || input.state.length > 2048) {
    throw invalidInput('eBay consent needs a state value');
  }
  const scopes = checkScopes(input.scopes, [EBAY_SCOPE_BASE]);
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.ruName,
    response_type: 'code',
    scope: scopes.join(' '),
    state: input.state
  });
  if (input.prompt) params.set('prompt', input.prompt);
  if (input.locale) {
    if (!/^[a-z]{2}-[A-Z]{2}$/.test(input.locale)) throw invalidInput('the eBay consent locale is malformed');
    params.set('locale', input.locale);
  }
  return `${ebayAuthOrigin(config.environment)}/oauth2/authorize?${params.toString()}`;
}

/* ------------------------------------------------------------------ consent state (CSRF) */

export interface ConsentState {
  /** Safe to put in the consent URL: it carries a hash of the nonce, not the nonce. */
  state: string;
  /** Keep server-side or in an httpOnly, short-lived cookie. Never in a URL or a log. */
  nonce: string;
  /** What the consent is for (an account or connection id), bound into `state`. */
  binding: string;
}

function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function stateHash(nonce: string, binding: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${nonce}.${binding}`));
  return base64url(new Uint8Array(digest));
}

/**
 * A fresh nonce and `state` for one consent attempt. `binding` (no dots) names what the consent is
 * for, so a tampered `state` cannot redirect the consent to something else.
 */
export async function createConsentState(binding: string): Promise<ConsentState> {
  if (typeof binding !== 'string' || binding === '' || binding.includes('.') || binding.length > 512) {
    throw invalidInput('the consent binding must be a non-empty string without dots');
  }
  const nonce = base64url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
  return { state: `${await stateHash(nonce, binding)}.${binding}`, nonce, binding };
}

/**
 * Checks the `state` eBay returned against the stored nonce and returns the binding. Every mismatch is
 * the same `invalid_input` error, and the comparison takes the same time wherever it differs.
 */
export async function verifyConsentState(
  state: string | null | undefined,
  nonce: string | null | undefined
): Promise<{ binding: string }> {
  const refuse = (): never => {
    throw invalidInput('the eBay consent state does not match the pending consent');
  };
  if (typeof state !== 'string' || typeof nonce !== 'string' || nonce === '') return refuse();
  const separator = state.indexOf('.');
  if (separator <= 0 || separator === state.length - 1) return refuse();
  const presented = state.slice(0, separator);
  const binding = state.slice(separator + 1);
  const expected = await stateHash(nonce, binding);
  if (presented.length !== expected.length) return refuse();
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ presented.charCodeAt(index);
  }
  if (difference !== 0) return refuse();
  return { binding };
}
