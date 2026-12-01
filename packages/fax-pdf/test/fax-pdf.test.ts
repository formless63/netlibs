import { describe, expect, it } from 'bun:test';
import { PDFDocument, PDFName } from 'pdf-lib';

import { prepareFax } from '@formless63/fax';

import {
  FaxPdfError,
  createFaxCoverPdf,
  fillPdfForm,
  inspectFaxTiff,
  listPdfFormFields,
  renderFaxToTiff
} from '../src/index.ts';

function tinyFaxTiff(): Uint8Array {
  // Minimal IFD for a fax-sized, 1-bit, CCITT Group 4 TIFF header.
  // No pixel strips: for validation/unit tests only, not transmission.
  const bytes = new Uint8Array(8 + 2 + 3 * 12 + 4);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x49; bytes[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 3, true);
  for (const [index, tag, value] of [[0, 256, 1728], [1, 258, 1], [2, 259, 4]] as const) {
    const at = 10 + index * 12;
    view.setUint16(at, tag, true);
    view.setUint16(at + 2, 3, true);
    view.setUint32(at + 4, 1, true);
    view.setUint16(at + 8, value, true);
  }
  view.setUint32(46, 0, true);
  return bytes;
}

async function sampleForm(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  form.createTextField('entity.name').addToPage(page, { x: 55, y: 660, width: 350, height: 24 });
  form.createCheckBox('entity.certified').addToPage(page, { x: 55, y: 620, width: 18, height: 18 });
  const state = form.createDropdown('entity.state');
  state.addOptions(['NY', 'PA']);
  state.addToPage(page, { x: 55, y: 575, width: 120, height: 24 });
  return doc.save();
}

describe('AcroForm utilities', () => {
  it('enumerates fields and preserves interactive fields by default', async () => {
    const input = await sampleForm();
    const descriptors = await listPdfFormFields(input);
    expect(descriptors.map((field) => field.kind)).toEqual(['text', 'checkbox', 'dropdown']);
    expect(descriptors[2]?.options).toEqual(['NY', 'PA']);
    const filled = await fillPdfForm(input, {
      'entity.name': 'Example LLC',
      'entity.certified': true,
      'entity.state': 'NY'
    });
    const result = await PDFDocument.load(filled);
    expect(result.getForm().getTextField('entity.name').getText()).toBe('Example LLC');
    expect(result.getForm().getCheckBox('entity.certified').isChecked()).toBe(true);
    expect(result.getForm().getDropdown('entity.state').getSelected()).toEqual(['NY']);
    expect(result.getForm().getFields()).toHaveLength(3);
    expect((await PDFDocument.load(input)).getForm().getTextField('entity.name').getText()).toBeUndefined();
  });

  it('flattens only on request, rejects missing fields and avoids leaking values', async () => {
    const input = await sampleForm();
    const staticPdf = await fillPdfForm(input, { 'entity.name': 'Example LLC' }, { flatten: true });
    const flattened = await PDFDocument.load(staticPdf);
    expect(flattened.getPage(0).node.Annots()).toBeUndefined();
    expect(flattened.catalog.get(PDFName.of('AcroForm'))).toBeUndefined();
    await expect(fillPdfForm(input, { 'not-here': 'PRIVATE-SSN-123' }))
      .rejects.toMatchObject({ code: 'field_not_found' });
    await expect(fillPdfForm(input, { 'entity.certified': 'yes' }))
      .rejects.toBeInstanceOf(FaxPdfError);
  });
});

describe('cover and TIFF preparation', () => {
  it('generates a letter cover and flows long notes to subsequent pages', async () => {
    const cover = await createFaxCoverPdf({
      from: 'Example LLC',
      to: 'NYS Division of Corporations',
      subject: 'Certificate of Assumed Name',
      message: 'Please review the attached documents. '.repeat(110),
      confidential: true
    }, { faxNumber: '+15184741418', dateLabel: 'December 1, 2026' });
    const doc = await PDFDocument.load(cover);
    expect(doc.getPageCount()).toBeGreaterThan(1);
    expect(doc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });

  it('rejects glyphs absent from the built-in cover font instead of silently dropping them', async () => {
    await expect(createFaxCoverPdf({ from: 'Example 🙂' })).rejects.toMatchObject({ code: 'unsupported_text' });
  });

  it('validates fax-compressed TIFF headers and rejects other compression', () => {
    const bytes = tinyFaxTiff();
    expect(inspectFaxTiff(bytes)).toEqual({ pages: 1, widths: [1728] });
    const wrong = new Uint8Array(bytes);
    new DataView(wrong.buffer).setUint16(10 + 2 * 12 + 8, 1, true);
    expect(() => inspectFaxTiff(wrong)).toThrow(FaxPdfError);
    const corrupt = new Uint8Array(bytes);
    new DataView(corrupt.buffer).setUint32(46, 8, true);
    expect(() => inspectFaxTiff(corrupt)).toThrow(FaxPdfError);
  });

  it('converts the cover first, then PDF/TIFF attachments without duplicating cover metadata', async () => {
    const pdf = await sampleForm();
    const tiff = tinyFaxTiff();
    const visited: Uint8Array[] = [];
    const converter = { convert: async (data: Uint8Array) => { visited.push(data); return tiff; } };
    const prepared = prepareFax({
      to: '+15184741418',
      documents: [
        { filename: 'filing.pdf', contentType: 'application/pdf', bytes: pdf },
        { filename: 'scan.tif', contentType: 'image/tiff', bytes: tiff }
      ],
      cover: { from: 'Example LLC', message: 'Enclosed.' }
    });
    const result = await renderFaxToTiff(prepared, converter);
    expect(result.cover).toBeUndefined();
    expect(result.documents.map((doc) => doc.filename)).toEqual(['cover.tif', 'document-001.tif', 'document-002.tif']);
    expect(result.documents.every((doc) => doc.contentType === 'image/tiff')).toBe(true);
    expect(visited).toHaveLength(2);
    expect(visited[1]).toBe(pdf);
    await expect(renderFaxToTiff(prepared, converter, { maxPages: 2 }))
      .rejects.toMatchObject({ code: 'too_large' });
    expect(prepared.cover?.from).toBe('Example LLC');
  });
});
