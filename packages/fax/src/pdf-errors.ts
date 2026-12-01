export type FaxPdfErrorCode =
  | 'invalid_pdf'
  | 'unsupported_form'
  | 'field_not_found'
  | 'invalid_field_value'
  | 'unsupported_text'
  | 'invalid_cover'
  | 'invalid_tiff'
  | 'too_large'
  | 'conversion_failed'
  | 'conversion_unavailable'
  | 'conversion_timeout'
  | 'aborted';

/** Does not expose field values, filenames, document contents or a Ghostscript log. */
export class FaxPdfError extends Error {
  override readonly name = 'FaxPdfError';
  readonly code: FaxPdfErrorCode;
  constructor(code: FaxPdfErrorCode) {
    super(`Fax document error (${code})`);
    this.code = code;
  }
}
