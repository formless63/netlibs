import { ProviderError, type ProviderErrorOptions } from '@formless63/provider-http';

export const PROVIDER = 'eBay';

/** eBay-specific reasons a caller can act on. */
export type EbayErrorCode =
  /**
   * The user's refresh token is expired, revoked or refused (`invalid_grant`). Only a new consent
   * (`consentUrl` then `exchangeCode`) fixes it; retrying does not.
   */
  | 'consent_required'
  /**
   * eBay did not recognize a seller name in a search filter (warning 12003). eBay then drops the
   * filter and answers with unrelated listings, so the page is refused.
   */
  | 'unknown_seller'
  /** A Trading call needs a numeric site id and the configured marketplace has none. */
  | 'marketplace_unsupported'
  /**
   * `onTokenRefreshed` rejected. The refreshed token was not adopted: the previous one stays current,
   * so the next call refreshes again and offers the new token again. The caller's own error is not
   * attached.
   */
  | 'token_store_failed';

export class EbayError extends ProviderError {
  readonly code: EbayErrorCode | null;

  constructor(options: Omit<ProviderErrorOptions, 'provider'> & { code?: EbayErrorCode }) {
    const { code, ...rest } = options;
    super({ ...rest, provider: PROVIDER });
    this.code = code ?? null;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), code: this.code };
  }
}

export function invalidInput(message: string, detail?: Record<string, unknown>): EbayError {
  return new EbayError({ kind: 'invalid_input', message, ...(detail ? { detail } : {}) });
}

export function invalidResponse(operation: string, message: string, status: number | null = null): EbayError {
  return new EbayError({ kind: 'invalid_response', message, operation, status });
}
