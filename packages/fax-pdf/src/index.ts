import { prepareFax, type FaxDocument, type PreparedFax } from '@formless63/fax';

import { createFaxCoverPdf, type FaxCoverOptions } from './cover.js';
import { FaxPdfError } from './errors.js';
import { inspectFaxTiff } from './tiff.js';

export { createFaxCoverPdf, type FaxCoverOptions } from './cover.js';
export { FaxPdfError, type FaxPdfErrorCode } from './errors.js';
export { fillPdfForm, listPdfFormFields, type PdfFieldDescriptor, type PdfFieldKind, type PdfFormFields, type PdfFormOptions, type PdfFormValue } from './forms.js';
export { inspectFaxTiff, type FaxTiffInfo } from './tiff.js';

export interface PdfToTiffConverter {
  convert(pdf: Uint8Array, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
}

export interface FaxPdfRenderOptions extends FaxCoverOptions {
  readonly signal?: AbortSignal;
  /** Total output pages, including the optional cover; default 100. */
  readonly maxPages?: number;
}

/** Turn a mixed PDF/TIFF fax + cover metadata into transport-neutral TIFF/F attachments. */
export async function renderFaxToTiff(
  prepared: PreparedFax,
  converter: PdfToTiffConverter,
  options: FaxPdfRenderOptions = {}
): Promise<PreparedFax> {
  const fax = prepareFax(prepared);
  const maxPages = options.maxPages ?? 100;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 200) throw new FaxPdfError('too_large');
  const documents: FaxDocument[] = [];
  let pages = 0;

  async function append(filename: string, bytes: Uint8Array): Promise<void> {
    const info = inspectFaxTiff(bytes, maxPages);
    pages += info.pages;
    if (pages > maxPages) throw new FaxPdfError('too_large');
    documents.push({ filename, contentType: 'image/tiff', bytes });
  }
  async function convert(pdf: Uint8Array): Promise<Uint8Array> {
    if (options.signal?.aborted) throw new FaxPdfError('aborted');
    return converter.convert(pdf, { ...(options.signal ? { signal: options.signal } : {}) });
  }

  if (fax.cover) {
    const pdf = await createFaxCoverPdf(fax.cover, { ...options, faxNumber: options.faxNumber ?? fax.to });
    await append('cover.tif', await convert(pdf));
  }
  for (const [index, document] of fax.documents.entries()) {
    if (options.signal?.aborted) throw new FaxPdfError('aborted');
    const bytes = document.contentType === 'application/pdf' ? await convert(document.bytes) : document.bytes;
    await append(`document-${String(index + 1).padStart(3, '0')}.tif`, bytes);
  }
  // The cover is now a real first-page document; it must not be rendered twice.
  return { to: fax.to, documents };
}
