export type ProductExtractErrorKind = 'invalid_input' | 'too_large' | 'unsupported_format';

/**
 * Thrown only for calls that cannot proceed: an invalid page URL, input over a limit, an
 * unknown format. Problems inside the page become diagnostics instead. Messages never include
 * page content and are safe to log.
 */
export class ProductExtractError extends Error {
  readonly kind: ProductExtractErrorKind;
  constructor(kind: ProductExtractErrorKind, message: string) {
    super(message);
    this.name = 'ProductExtractError';
    this.kind = kind;
  }
}
