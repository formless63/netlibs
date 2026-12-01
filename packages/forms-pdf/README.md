# @formless63/forms-pdf

Provider-neutral PDF AcroForm field inspection, filling and flattening. Works in
Node, Bun and browser applications using `pdf-lib` without requiring any fax or
telephony package.

**Status:** experimental. The test suite covers forms generated with pdf-lib.

```ts
import { listPdfFormFields, fillPdfForm } from '@formless63/forms-pdf';

declare const originalPdf: Uint8Array;
const fields = await listPdfFormFields(originalPdf);
const completedPdf = await fillPdfForm(originalPdf, {
  'Business.Name': 'Example LLC'
}, { flatten: true });
```

- Supports AcroForm text fields, checkboxes, radio groups, dropdowns and option lists.
- Interactive fields are preserved by default; `flatten: true` produces a static PDF,
  removing widget annotations and the AcroForm field tree.
- Rejects unknown fields, unsupported values, XFA and signature fields instead of
  guessing. It does not edit scanned documents or provide an overlay editor/OCR.
- Error codes never include field contents or document bytes. The caller owns
  upload limits, sensitive-document retention and access control.
- Preview PDFs using `@formless63/viewer-pdf` where applicable, and validate
  generated appearance streams in the browser before submitting a filing.

See the [pdf-lib forms documentation](https://pdf-lib.js.org/docs/api/classes/pdfform).
