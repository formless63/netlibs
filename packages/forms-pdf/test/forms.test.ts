import { describe, expect, it } from 'bun:test';
import { PDFDocument, PDFName } from 'pdf-lib';

import { PdfFormsError, fillPdfForm, listPdfFormFields } from '../src/index.ts';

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
      .rejects.toBeInstanceOf(PdfFormsError);
  });
});
