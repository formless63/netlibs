# @formless63/fax

A small provider-neutral outbound fax contract for Node, Bun and browser applications. It validates
destinations, document metadata and cover-page fields, then hands the job to an injected transport.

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

## Boundaries

- The application owns PDF editing, completed form storage, cover-page rendering, retries, job
  scheduling, authentication and the user interface. Cover metadata is **not** a rendered cover page.
- A transport owns the carrier connection, conversion to its accepted format, transmission and
  normalized status. No network, subprocess, Bluetooth or Asterisk dependencies are loaded here.
- Numbers must be E.164 (`+15184741418`) by default. US/Canadian national numbers may be entered
  as 10 digits, or 11 beginning with `1`, when calling code `1` is given. Other countries require
  explicit E.164; this package does not guess national trunk prefixes.
- Errors never echo phone numbers, document names or payloads. Do not log raw requests or fax
  documents. Set application-specific file size limits and purge files containing sensitive data.
- A queued submission is not delivery. `sent` means the fax session reported a successful transfer;
  it does **not** prove a government agency accepted or processed a document.

## Planned adapter

The first experimental transport will use Asterisk `chan_mobile` to originate a call through a
paired Bluetooth phone, and `SendFAX` (SpanDSP) to transmit a prepared TIFF/F file. Asterisk
stays a host-level service; a Node adapter can talk to its Manager Interface (AMI). The bridge
must be tested with a real recipient before declaring Bluetooth cellular fax reliable.

The generic `FaxTransport` shape also accommodates SIP trunks or hosted fax APIs without forcing
their dependencies into this package.
