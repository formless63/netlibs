# @formless63/fax-pdf

Reusable outbound fax document preparation for Node/Bun and browser applications.
This package is provider-neutral: it does not depend on Asterisk, Bluetooth or a fax API.

**Status:** experimental and private pending a successful end-to-end transmission.

## Pieces

- `listPdfFormFields`: enumerate AcroForm field names/types/choices for a forms UI.
- `fillPdfForm`: fill AcroForm text, checkbox, radio, dropdown and option-list
  fields. Keeps the PDF editable by default; `{ flatten: true }` produces a static
  copy for a completed filing.
- `createFaxCoverPdf`: generate a US-letter cover sheet, including confidential
  marking and multiple pages for long messages.
- `renderFaxToTiff`: place the rendered cover first, convert PDFs through an
  injected converter, preserve fax-ready TIFF pages and return a new
  `PreparedFax` with no unrendered cover metadata.
- `inspectFaxTiff`: validate classic TIFF headers, IFD chain, Group 4 compression,
  one-bit depth and fax width; this is **not** a full pixel decoder.
- `@formless63/fax-pdf/ghostscript`: optional Node-only converter that executes
  local Ghostscript with `tiffg4`, 204x196 DPI and fax-width adjustment. It creates
  per-job private temporary files, has size/time limits, and does not invoke a shell.

## Putting the packages together

```ts
import { prepareFax } from '@formless63/fax';
import { fillPdfForm, renderFaxToTiff } from '@formless63/fax-pdf';
import { createGhostscriptFaxConverter } from '@formless63/fax-pdf/ghostscript';
import { AmiTcpClient, AsteriskFaxTransport, createLocalTiffStager, mobileChannel } from '@formless63/fax-asterisk';

declare const originalPdf: Uint8Array;
const filled = await fillPdfForm(originalPdf, {
  'Business.Name': 'Example LLC'
}, { flatten: true });

const prepared = prepareFax({
  to: '+15184741418',
  documents: [{ filename: 'assumed-name.pdf', contentType: 'application/pdf', bytes: filled }],
  cover: { from: 'Example LLC', subject: 'Certificate of Assumed Name' }
});

const converter = createGhostscriptFaxConverter();
const readyToSend = await renderFaxToTiff(prepared, converter);

const ami = new AmiTcpClient({
  username: process.env.ASTERISK_AMI_USER!,
  secret: process.env.ASTERISK_AMI_SECRET!
});
await ami.connect();
const transport = new AsteriskFaxTransport({
  ami,
  stager: createLocalTiffStager({ directory: '/var/spool/asterisk/fax-out' }),
  channelForNumber: mobileChannel('pixel')
});
const submitted = await transport.send(readyToSend); // queued does not mean sent
```

The code above shows the **composition point**, not a tested cellular fax
deployment. The Asterisk dialplan/AMI and shared directory must be configured
as documented in `@formless63/fax-asterisk`. Only its explicit result event
can advance the job to `sent`.

## Boundaries

- `pdf-lib` supports PDF **AcroForms**; scanned forms, XFA, and PDF documents
  with signature fields are not handled by the filling helper. A UI may overlay
  text on scanned pages and export its own finalized PDF, then use the converter.
- No PDF viewer, editor UI, field-mapping wizard, OCR, storage, automatic retry
  or queue is bundled. The application owns those pieces.
- Standard built-in PDF fonts have limited glyph coverage. Unsupported Unicode
  cover characters are rejected explicitly instead of dropped. Custom fonts
  can be added later by a custom cover renderer.
- Interactive fields remain interactive unless `flatten: true` is requested.
  The transport preparation rasterizes all pages, so the transmitted TIFF
  cannot contain editable form widgets.
- Ghostscript must be installed separately and kept patched. It parses
  potentially malicious PDFs; use a sandboxed worker/container with CPU, RAM,
  disk and process limits for untrusted uploads. Only run this Node converter
  on the **server**, not from a browser.
- The conversion tool accepts up to 20 MiB of input and 30 MiB of output per
  document by default, with a 60-second timeout. The render helper caps a job
  at 100 pages by default. Configure limits for your expected workload.
- Temporary files are removed on success and ordinary failure. The caller
  controls retention of the original and final documents.
- Native Ghostscript is distributed under AGPL/commercial licensing; check your
  deployment and distribution obligations separately before packaging it.

See the [Ghostscript TIFF/fax device documentation](https://ghostscript.readthedocs.io/en/latest/Devices.html)
and [pdf-lib forms documentation](https://pdf-lib.js.org/docs/api/classes/pdfform).
