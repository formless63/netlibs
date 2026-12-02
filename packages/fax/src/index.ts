/**
 * Outbound fax contracts and validation. No calls, PDFs, storage, queues or
 * platform dependencies are created by this package.
 *
 * Document bytes are sensitive: applications own their retention and must not
 * write documents or submitted requests to ordinary logs.
 */

/** A supported input for fax preparation. A transport may need to convert it. */
export type FaxDocumentType = 'application/pdf' | 'image/tiff';

export interface FaxDocument {
  /** Display name, not a filesystem path. */
  readonly filename: string;
  readonly contentType: FaxDocumentType;
  readonly bytes: Uint8Array;
}

/** Data for a cover sheet; rendering it is the application's responsibility. */
export interface FaxCover {
  readonly from: string;
  readonly to?: string;
  readonly subject?: string;
  readonly message?: string;
  readonly confidential?: boolean;
}

export interface FaxDraft {
  /** E.164, or a national number if a default calling code is provided. */
  readonly to: string;
  /** In transmission order. The generated cover sheet is separate. */
  readonly documents: readonly FaxDocument[];
  readonly cover?: FaxCover;
}

export interface PreparedFax {
  /** Canonical E.164 number, e.g. +15185550142. */
  readonly to: string;
  readonly documents: readonly FaxDocument[];
  readonly cover?: FaxCover;
}

export interface FaxPreparationOptions {
  /** "1" allows US/Canada national numbers. Other countries require explicit E.164. */
  readonly defaultCountryCallingCode?: string;
  /** Optional application-level safety limits. */
  readonly maxDocuments?: number;
  readonly maxTotalBytes?: number;
}

export interface FaxRequestOptions {
  readonly signal?: AbortSignal;
}

/** Sent means fax transmission succeeded, not that the recipient accepted a filing. */
export type FaxState = 'queued' | 'connecting' | 'dialing' | 'sending' | 'sent' | 'failed' | 'canceled';

export interface FaxStatus {
  readonly id: string;
  readonly state: FaxState;
  readonly pagesSent: number | null;
  /** Machine-readable reason, never arbitrary provider text or document data. */
  readonly errorCode?: string;
}

export interface FaxAvailability {
  readonly available: boolean;
  /** Stable code such as "phone_disconnected"; no device identifier or secret. */
  readonly reasonCode?: string;
}

/** One delivery backend. The application owns storage, retries and scheduling. */
export interface FaxTransport {
  readonly id: string;
  availability(options?: FaxRequestOptions): Promise<FaxAvailability>;
  /** Submit once: a queued result does not mean the remote machine received it. */
  send(fax: PreparedFax, options?: FaxRequestOptions): Promise<FaxStatus>;
  getStatus(id: string, options?: FaxRequestOptions): Promise<FaxStatus>;
}

export type FaxInputErrorCode =
  | 'invalid_number'
  | 'invalid_document'
  | 'too_many_documents'
  | 'too_large'
  | 'invalid_cover';

/** Messages deliberately exclude phone numbers, filenames and document text. */
export class FaxInputError extends Error {
  override readonly name = 'FaxInputError';
  readonly code: FaxInputErrorCode;
  constructor(code: FaxInputErrorCode) {
    super(`Invalid fax request (${code})`);
    this.code = code;
  }
}

/** Convert an international or explicitly contextualized national number to E.164. */
export function normalizeFaxNumber(value: string, defaultCountryCallingCode?: string): string {
  if (typeof value !== 'string') throw new FaxInputError('invalid_number');
  const input = value.trim();
  if (!/^[+\d().\s-]+$/.test(input)) throw new FaxInputError('invalid_number');
  const digits = input.replace(/[().\s-]/g, '');
  if (digits.startsWith('+')) {
    if (!/^\+[1-9]\d{6,14}$/.test(digits)) throw new FaxInputError('invalid_number');
    return digits;
  }
  // National trunk prefixes are country-specific. Never guess them outside NANP.
  if (defaultCountryCallingCode !== '1') {
    throw new FaxInputError('invalid_number');
  }
  // NANP numbers may be entered as ten digits or eleven digits beginning with 1.
  if (defaultCountryCallingCode === '1' && digits.length === 11 && digits.startsWith('1')) {
    return normalizeFaxNumber(`+${digits}`);
  }
  if (defaultCountryCallingCode === '1' && digits.length !== 10) throw new FaxInputError('invalid_number');
  return normalizeFaxNumber(`+${defaultCountryCallingCode}${digits}`);
}

function validText(value: unknown, maxLength: number, allowNewlines = false): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength &&
    !(allowNewlines ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value);
}

/** One source of truth for cover validation in both draft preparation and PDF rendering. */
export function normalizeFaxCover(cover: FaxCover): FaxCover {
  if (!cover || !validText(cover.from, 200) ||
    (cover.to !== undefined && !validText(cover.to, 200)) ||
    (cover.subject !== undefined && !validText(cover.subject, 200)) ||
    (cover.message !== undefined && !validText(cover.message, 5_000, true)) ||
    (cover.confidential !== undefined && typeof cover.confidential !== 'boolean')) {
    throw new FaxInputError('invalid_cover');
  }
  return {
    from: cover.from.trim(),
    ...(cover.to !== undefined ? { to: cover.to.trim() } : {}),
    ...(cover.subject !== undefined ? { subject: cover.subject.trim() } : {}),
    ...(cover.message !== undefined ? { message: cover.message.trim() } : {}),
    ...(cover.confidential !== undefined ? { confidential: cover.confidential } : {})
  };
}

/** Validate a draft without uploading, logging, changing or storing its contents. */
export function prepareFax(draft: FaxDraft, options: FaxPreparationOptions = {}): PreparedFax {
  const to = normalizeFaxNumber(draft.to, options.defaultCountryCallingCode);
  if (!Array.isArray(draft.documents) || draft.documents.length === 0) {
    throw new FaxInputError('invalid_document');
  }
  if (options.maxDocuments !== undefined && (
    !Number.isSafeInteger(options.maxDocuments) || options.maxDocuments < 1 || draft.documents.length > options.maxDocuments
  )) throw new FaxInputError('too_many_documents');
  let totalBytes = 0;
  const documents = draft.documents.map((document) => {
    if (!document || !validText(document.filename, 255) || /[/\\]/.test(document.filename) ||
      document.filename === '.' || document.filename === '..' ||
      (document.contentType !== 'application/pdf' && document.contentType !== 'image/tiff') ||
      !(document.bytes instanceof Uint8Array) || document.bytes.byteLength === 0) {
      throw new FaxInputError('invalid_document');
    }
    totalBytes += document.bytes.byteLength;
    // Preserve byte identity; callers must retain ownership until submission completes.
    return { filename: document.filename.trim(), contentType: document.contentType, bytes: document.bytes };
  });
  if (options.maxTotalBytes !== undefined && (
    !Number.isSafeInteger(options.maxTotalBytes) || options.maxTotalBytes < 1 || totalBytes > options.maxTotalBytes
  )) throw new FaxInputError('too_large');

  let cover: FaxCover | undefined;
  if (draft.cover !== undefined) {
    cover = normalizeFaxCover(draft.cover);
  }
  return { to, documents, ...(cover !== undefined ? { cover } : {}) };
}

/** Validate, then submit exactly once. No hidden retries or persistence. */
export function submitFax(
  transport: FaxTransport,
  draft: FaxDraft,
  preparation: FaxPreparationOptions = {},
  options: FaxRequestOptions = {}
): Promise<FaxStatus> {
  if (options.signal?.aborted) return Promise.reject(options.signal.reason);
  return transport.send(prepareFax(draft, preparation), options);
}
