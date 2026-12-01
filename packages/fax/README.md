# @formless63/fax

A provider-neutral outbound fax contract and document preparation toolkit for
Node, Bun and browser applications. The root import validates destinations,
documents and cover metadata without loading a PDF parser or native tools.

**Status:** experimental. The package is private until a real transmission backend has passed an end-to-end test.

```ts
import { submitFax, type FaxTransport } from '@formless63/fax';

declare const transport: FaxTransport;
declare const pdf: Uint8Array;

const result = await submitFax(transport, {
  to: '(518) 474-1418',
  documents: [{ filename: 'filing.pdf', contentType: 'application/pdf', bytes: pdf }],
  cover: { from: 'Example LLC', subject: 'Certificate of Assumed Name' }
}, { defaultCountryCallingCode: '1', maxDocuments: 10, maxTotalBytes: 20 * 1024 * 1024 });

// Save result.id in your app; poll transport.getStatus(result.id) using your own job runner.
```

## Optional fax document tools

`@formless63/fax/pdf` provides:

- `createFaxCoverPdf`: US-letter cover sheet with confidential marking and
  multipage notes.
- `renderFaxToTiff`: place the cover first, convert PDF attachments with an
  injected converter, preserve TIFF/F attachments, and enforce page limits.
- `inspectFaxTiff`: validate classic TIFF headers, IFDs, Group 4 compression,
  one-bit depth and fax width (not a complete pixel decoder). Also exported
  by lightweight `@formless63/fax/tiff` for transport implementations.

Server-side `@formless63/fax/ghostscript` provides `createGhostscriptFaxConverter`.
It calls locally installed Ghostscript to produce CCITT Group 4 TIFF/F at 204x196
DPI, with bounded private temporary files, timeout/size limits, no shell, and no
inherited application secrets. The Node-only converter is never imported by
the root or browser-safe `/pdf` entry points.

Generic PDF form filling lives separately in `@formless63/forms-pdf`, and
Asterisk transport uses `@formless63/ami-asterisk` and `@formless63/fax-asterisk`.

```ts
import { prepareFax } from '@formless63/fax';
import { fillPdfForm } from '@formless63/forms-pdf';
import { renderFaxToTiff } from '@formless63/fax/pdf';
import { createGhostscriptFaxConverter } from '@formless63/fax/ghostscript';

declare const originalPdf: Uint8Array;
const completed = await fillPdfForm(originalPdf, { 'Business.Name': 'Example LLC' }, { flatten: true });
const draft = prepareFax({
  to: '+15184741418',
  documents: [{ filename: 'filing.pdf', contentType: 'application/pdf', bytes: completed }],
  cover: { from: 'Example LLC', subject: 'Certificate of Assumed Name' }
});
const ready = await renderFaxToTiff(draft, createGhostscriptFaxConverter());
// Supply "ready" to a FaxTransport, such as @formless63/fax-asterisk.
```

## Boundaries

- The application owns PDF editing UI, completed form storage, retries, job
  scheduling, authentication and the user interface. Cover metadata is **not** a
  rendered cover page until `/pdf` is called.
- A transport owns the carrier connection, transmission and normalized status.
  The root import does not create network, subprocess, Bluetooth or Asterisk dependencies.
- Numbers must be E.164 (`+15184741418`) by default. US/Canadian national numbers may be entered
  as 10 digits, or 11 beginning with `1`, when calling code `1` is given. Other countries require
  explicit E.164; this package does not guess national trunk prefixes.
- Errors never echo phone numbers, document names or payloads. Do not log raw requests or fax
  documents. Set application-specific file size limits and purge files containing sensitive data.
- A queued submission is not delivery. `sent` means the fax session reported a successful transfer;
  it does **not** prove a government agency accepted or processed a document.

## Experimental adapter

An experimental transport uses Asterisk `chan_mobile` to originate a call through a
paired Bluetooth phone, and `SendFAX` (SpanDSP) to transmit a prepared TIFF/F file. Asterisk
stays a host-level service; a Node adapter can talk to its Manager Interface (AMI). The bridge
must be tested with a real recipient before declaring Bluetooth cellular fax reliable.

The generic `FaxTransport` shape also accommodates SIP trunks or hosted fax APIs without forcing
their dependencies into this package.

## PDF conversion limits

Ghostscript must be separately installed, patched and sandboxed for untrusted
PDFs. The default converter caps each input at 20 MiB, output at 30 MiB and
execution at 60 seconds; the render helper caps an entire fax at 100 pages.
Native Ghostscript is AGPL/commercial licensed; review deployment/distribution
obligations before redistributing it. Unsupported Unicode glyphs in the default
cover font fail explicitly instead of being silently omitted.
