import {
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFName,
  PDFRef,
  PDFRadioGroup,
  PDFSignature,
  PDFTextField,
  type PDFField
} from 'pdf-lib';

import { PdfFormsError } from './errors.js';

export { PdfFormsError, type PdfFormsErrorCode } from './errors.js';

export type PdfFormValue = string | boolean | readonly string[];
export type PdfFormFields = Readonly<Record<string, PdfFormValue>>;
export type PdfFieldKind = 'text' | 'checkbox' | 'radio' | 'dropdown' | 'option_list' | 'signature' | 'unknown';

export interface PdfFieldDescriptor {
  readonly name: string;
  readonly kind: PdfFieldKind;
  readonly required: boolean;
  readonly options?: readonly string[];
}

export interface PdfFormOptions {
  /** Default false: retain interactive fields until a static output is intentionally requested. */
  readonly flatten?: boolean;
  readonly maxInputBytes?: number;
}

function fieldKind(field: PDFField): PdfFieldKind {
  if (field instanceof PDFTextField) return 'text';
  if (field instanceof PDFCheckBox) return 'checkbox';
  if (field instanceof PDFRadioGroup) return 'radio';
  if (field instanceof PDFDropdown) return 'dropdown';
  if (field instanceof PDFOptionList) return 'option_list';
  if (field instanceof PDFSignature) return 'signature';
  return 'unknown';
}

async function loadForm(pdf: Uint8Array, options: PdfFormOptions): Promise<PDFDocument> {
  const limit = options.maxInputBytes ?? 20 * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1 || !(pdf instanceof Uint8Array) ||
    pdf.byteLength === 0 || pdf.byteLength > limit) throw new PdfFormsError('too_large');
  try {
    const doc = await PDFDocument.load(pdf);
    const form = doc.getForm();
    if (form.hasXFA() || form.getFields().some((field) => field instanceof PDFSignature)) {
      throw new PdfFormsError('unsupported_form');
    }
    return doc;
  } catch (error) {
    if (error instanceof PdfFormsError) throw error;
    throw new PdfFormsError('invalid_pdf');
  }
}

/** Enumerate actual AcroForm fields. A scanned/non-interactive PDF returns []. */
export async function listPdfFormFields(pdf: Uint8Array, options: PdfFormOptions = {}): Promise<readonly PdfFieldDescriptor[]> {
  const doc = await loadForm(pdf, options);
  return doc.getForm().getFields().map((field) => {
    const kind = fieldKind(field);
    const choices = field instanceof PDFDropdown || field instanceof PDFOptionList || field instanceof PDFRadioGroup
      ? field.getOptions()
      : undefined;
    return {
      name: field.getName(),
      kind,
      required: field.isRequired(),
      ...(choices ? { options: choices } : {})
    };
  });
}

/** Fill by canonical AcroForm field name. Unknown/unsupported fields fail closed. */
export async function fillPdfForm(
  pdf: Uint8Array,
  values: PdfFormFields,
  options: PdfFormOptions = {}
): Promise<Uint8Array> {
  const doc = await loadForm(pdf, options);
  const form = doc.getForm();
  const fields = new Map(form.getFields().map((field) => [field.getName(), field]));
  for (const [name, value] of Object.entries(values)) {
    const field = fields.get(name);
    if (!field) throw new PdfFormsError('field_not_found');
    try {
      if (field instanceof PDFTextField && typeof value === 'string') field.setText(value);
      else if (field instanceof PDFCheckBox && typeof value === 'boolean') value ? field.check() : field.uncheck();
      else if (field instanceof PDFRadioGroup && typeof value === 'string' && field.getOptions().includes(value)) field.select(value);
      else if (field instanceof PDFDropdown && typeof value === 'string' && field.getOptions().includes(value)) field.select(value);
      else if (field instanceof PDFOptionList && Array.isArray(value) &&
        value.every((choice) => typeof choice === 'string' && field.getOptions().includes(choice))) field.select([...value]);
      else throw new PdfFormsError('invalid_field_value');
    } catch (error) {
      if (error instanceof PdfFormsError) throw error;
      throw new PdfFormsError('invalid_field_value');
    }
  }
  try {
    if (options.flatten) {
      form.flatten();
      // pdf-lib 1.17 can leave /Annots pointing at deleted /Widget objects.
      // Remove only widget/dangling references; preserve unrelated annotations.
      for (const page of doc.getPages()) {
        const annots = page.node.Annots();
        if (!annots) continue;
        for (let i = annots.size() - 1; i >= 0; i--) {
          const ref = annots.get(i);
          if (!(ref instanceof PDFRef)) continue;
          const annotation = doc.context.lookupMaybe(ref, PDFDict);
          if (!annotation || annotation.get(PDFName.of('Subtype'))?.toString() === '/Widget') {
            page.node.removeAnnot(ref);
          }
        }
        if (annots.size() === 0) page.node.delete(PDFName.of('Annots'));
      }
      doc.catalog.delete(PDFName.of('AcroForm'));
    }
    return await doc.save();
  } catch {
    // Can include an unsupported font glyph or stale/invalid appearance stream.
    throw new PdfFormsError('invalid_pdf');
  }
}
