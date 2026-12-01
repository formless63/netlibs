import { FaxPdfError } from './pdf-errors.js';

/** Parsed page count and widths for baseline classic CCITT Group 4 TIFF/F. */
export interface FaxTiffInfo {
  readonly pages: number;
  readonly widths: readonly number[];
}

const STANDARD_FAX_WIDTHS = new Set([1728, 2048, 2432]);

/**
 * Validate the TIFF headers/IFD chain (not full CCITT pixel decoding).
 * Catches uncompressed, truncated, cyclic and non-fax-width output before
 * handing it to Asterisk. Only classic TIFF is accepted, not BigTIFF.
 */
export function inspectFaxTiff(bytes: Uint8Array, maxPages = 200): FaxTiffInfo {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8 ||
    !Number.isSafeInteger(maxPages) || maxPages < 1) throw new FaxPdfError('invalid_tiff');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = bytes[0] === 0x49 && bytes[1] === 0x49;
  if ((!little && !(bytes[0] === 0x4d && bytes[1] === 0x4d)) ||
    view.getUint16(2, little) !== 42) throw new FaxPdfError('invalid_tiff');

  function u16(offset: number): number {
    if (offset < 0 || offset + 2 > view.byteLength) throw new FaxPdfError('invalid_tiff');
    return view.getUint16(offset, little);
  }
  function u32(offset: number): number {
    if (offset < 0 || offset + 4 > view.byteLength) throw new FaxPdfError('invalid_tiff');
    return view.getUint32(offset, little);
  }
  let offset = u32(4);
  const seen = new Set<number>();
  const widths: number[] = [];
  while (offset !== 0) {
    if (seen.has(offset) || seen.size >= maxPages) throw new FaxPdfError('invalid_tiff');
    seen.add(offset);
    const entries = u16(offset);
    const nextLocation = offset + 2 + entries * 12;
    if (nextLocation + 4 > view.byteLength) throw new FaxPdfError('invalid_tiff');
    let width: number | undefined;
    let compression: number | undefined;
    let bitsPerSample = 1;
    for (let i = 0; i < entries; i++) {
      const at = offset + 2 + i * 12;
      const tag = u16(at);
      if (tag !== 256 && tag !== 258 && tag !== 259) continue;
      const type = u16(at + 2);
      if (u32(at + 4) !== 1 || (type !== 3 && type !== 4)) throw new FaxPdfError('invalid_tiff');
      const value = type === 3 ? u16(at + 8) : u32(at + 8);
      if (tag === 256) width = value;
      if (tag === 258) bitsPerSample = value;
      if (tag === 259) compression = value;
    }
    if (compression !== 4 || bitsPerSample !== 1 || width === undefined ||
      !STANDARD_FAX_WIDTHS.has(width)) throw new FaxPdfError('invalid_tiff');
    widths.push(width);
    offset = u32(nextLocation);
  }
  if (widths.length === 0) throw new FaxPdfError('invalid_tiff');
  return { pages: widths.length, widths };
}
