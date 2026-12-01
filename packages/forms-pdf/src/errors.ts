export type PdfFormsErrorCode =
  | 'invalid_pdf'
  | 'unsupported_form'
  | 'field_not_found'
  | 'invalid_field_value'
  | 'too_large';

/** Never exposes field values, uploaded PDF bytes or filenames. */
export class PdfFormsError extends Error {
  override readonly name = 'PdfFormsError';
  readonly code: PdfFormsErrorCode;

  constructor(code: PdfFormsErrorCode) {
    super(`PDF form error (${code})`);
    this.code = code;
  }
}
