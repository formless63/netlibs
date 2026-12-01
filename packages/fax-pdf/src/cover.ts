import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

import type { FaxCover } from '@formless63/fax';

import { FaxPdfError } from './errors.js';

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 54;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const INK = rgb(0.11, 0.14, 0.19);
const MUTED = rgb(0.4, 0.45, 0.51);

export interface FaxCoverOptions {
  /** Optional normalized phone number, shown on the cover. */
  readonly faxNumber?: string;
  /** Caller-supplied date label; never inferred from a server's timezone. */
  readonly dateLabel?: string;
}

function checkedText(value: unknown, maxLength: number, allowNewlines = false): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength ||
    (allowNewlines ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value)) {
    throw new FaxPdfError('invalid_cover');
  }
  return value.trim();
}

function draw(page: PDFPage, font: PDFFont, text: string, x: number, y: number, size: number, color = INK): void {
  try {
    page.drawText(text, { x, y, size, font, color });
  } catch {
    throw new FaxPdfError('unsupported_text');
  }
}

/** Wrap by font metrics, breaking unusually long words if necessary. */
function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!paragraph.trim()) { lines.push(''); continue; }
    let line = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      try {
        if (font.widthOfTextAtSize(candidate, size) <= width) { line = candidate; continue; }
      } catch {
        throw new FaxPdfError('unsupported_text');
      }
      if (line) { lines.push(line); line = ''; }
      for (const character of word) {
        const attempt = line + character;
        if (font.widthOfTextAtSize(attempt, size) > width && line) {
          lines.push(line);
          line = character;
        } else line = attempt;
      }
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Generate a legible US-letter cover PDF (multiple pages for long notes).
 * This is a generic template; apps may provide their own cover renderer.
 */
export async function createFaxCoverPdf(cover: FaxCover, options: FaxCoverOptions = {}): Promise<Uint8Array> {
  const from = checkedText(cover.from, 200);
  const to = cover.to === undefined ? undefined : checkedText(cover.to, 200);
  const subject = cover.subject === undefined ? undefined : checkedText(cover.subject, 200);
  const message = cover.message === undefined ? undefined : checkedText(cover.message, 5_000, true);
  const faxNumber = options.faxNumber === undefined ? undefined : checkedText(options.faxNumber, 30);
  const dateLabel = options.dateLabel === undefined ? undefined : checkedText(options.dateLabel, 40);
  if (cover.confidential !== undefined && typeof cover.confidential !== 'boolean') {
    throw new FaxPdfError('invalid_cover');
  }
  const doc = await PDFDocument.create();
  const normal = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  draw(page, bold, 'FAX COVER SHEET', MARGIN, 730, 23);
  if (cover.confidential) {
    page.drawRectangle({ x: 435, y: 729, width: 123, height: 22, borderColor: INK, borderWidth: 1 });
    draw(page, bold, 'CONFIDENTIAL', 443, 736, 10);
  }
  page.drawLine({ start: { x: MARGIN, y: 710 }, end: { x: PAGE_WIDTH - MARGIN, y: 710 }, thickness: 1.5, color: INK });
  let y = 678;
  const field = (label: string, value: string | undefined) => {
    if (value === undefined) return;
    draw(page, bold, label, MARGIN, y, 10, MUTED);
    for (const line of wrap(value, normal, 12, CONTENT_WIDTH - 102)) {
      draw(page, normal, line, MARGIN + 102, y, 12);
      y -= 18;
    }
    y -= 12;
  };
  field('FROM', from);
  field('TO', to);
  field('FAX NUMBER', faxNumber);
  field('DATE', dateLabel);
  field('SUBJECT', subject);
  if (message) {
    y -= 9;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: PAGE_WIDTH - MARGIN, y }, thickness: 0.6, color: MUTED });
    y -= 26;
    draw(page, bold, 'MESSAGE', MARGIN, y, 11, MUTED);
    y -= 25;
    let active = page;
    for (const line of wrap(message, normal, 11, CONTENT_WIDTH)) {
      if (y < 65) {
        active = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
        draw(active, bold, 'FAX COVER SHEET - CONTINUED', MARGIN, PAGE_HEIGHT - 54, 14);
        y = PAGE_HEIGHT - 90;
      }
      draw(active, normal, line, MARGIN, y, 11);
      y -= 17;
    }
  }
  try { return await doc.save(); } catch { throw new FaxPdfError('invalid_cover'); }
}
