# @formless63/fax-asterisk

Experimental, outbound-only fax adapter for Asterisk 22+ using AMI `Originate`,
`SendFAX` and an explicit fax-result `UserEvent`.

**Status:** private, untested against physical Asterisk and a cellular phone. AMI
unit tests use a mock server. This is not evidence that Bluetooth voice audio can
carry fax reliably.

## Requirements

- Asterisk with `res_fax` and `res_fax_spandsp` (or another working fax backend).
- A configured outbound channel, for example `chan_mobile` with a paired Bluetooth
  phone, or a PJSIP endpoint. `mobileChannel('pixel')` formats the former.
- AMI enabled on **127.0.0.1 only**. Use an SSH tunnel for a remote PBX; do not
  expose unencrypted AMI (or its password) over the LAN or internet. The built-in
  client, now provided by `@formless63/ami-asterisk`, does not support remote
  plaintext connections or auto-reconnects.
- A shared, pre-existing staging directory readable by Asterisk. The built-in
  stager writes mode 0700 directories and 0600 files; run Node and Asterisk as
  the same OS user or provide your own secure staging bridge.
- Already rendered, fax-compatible TIFF/F data. The stager reuses
  `@formless63/fax/tiff` for basic TIFF/IFD, Group 4 and page-width validation;
  it does not decode or verify the complete compressed pixel stream.

## Asterisk dialplan

Configure `extensions.conf` with a restricted context for the adapter. The
`h` extension matters: if the remote side hangs up during SendFAX, processing
may skip the next priority. Duplicate result events are handled idempotently.

```asterisk
[netlibs-fax]
exten => s,1,NoOp(Netlibs outbound fax)
 same => n,SendFAX(${NETLIBS_FAX_FILES},s)
 same => n,UserEvent(NetlibsFaxResult,JobId:${NETLIBS_FAX_ID},Status:${FAXSTATUS},Pages:${FAXPAGES})
 same => n,Hangup()
exten => h,1,UserEvent(NetlibsFaxResult,JobId:${NETLIBS_FAX_ID},Status:${FAXSTATUS},Pages:${FAXPAGES})
```

The client sends `Context=netlibs-fax`, `Exten=s`, repeated `Variable` headers
with `NETLIBS_FAX_ID` and `NETLIBS_FAX_FILES`, plus an asynchronous `Originate`
action. Adjust the context only if you also adjust the adapter option.
Keep the AMI account restricted to the required `originate` and `system`
write permissions and `call`/`user` read events; never grant `command`.
See [Asterisk AMI documentation](https://docs.asterisk.org/Configuration/Interfaces/Asterisk-Manager-Interface-AMI/AMI-v2-Specification/).

## Node example

```ts
import { prepareFax } from '@formless63/fax';
import { AmiTcpClient } from '@formless63/ami-asterisk';
import { AsteriskFaxTransport, createLocalTiffStager, mobileChannel } from '@formless63/fax-asterisk';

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

declare const faxReadyTiff: Uint8Array;
const fax = prepareFax({
  to: '+15184741418',
  documents: [{ filename: 'filing.tif', contentType: 'image/tiff', bytes: faxReadyTiff }]
});
const submitted = await transport.send(fax); // queued is not a successful fax
// Persist submitted.id and poll transport.getStatus(submitted.id), or record
// events in your own job store. No automatic retries.
```

The Loxep PDF editor remains outside this transport. Fax-specific cover and PDF
preparation are available from `@formless63/fax/pdf` and `/ghostscript`.
The default stager **rejects PDF documents and cover metadata** rather than
silently dropping them. Prepare cover-page TIFF plus other TIFF/F pages before
calling this adapter, or supply a custom `FaxFileStager`.

## Result semantics and safety

- `OriginateResponse: Success` confirms the call originated, **not** that a fax
  was transmitted. Neither a `SendFAX` AMI event nor `FAXStatus` progress is
  treated as proof of success. Only `NetlibsFaxResult` with `FAXSTATUS=SUCCESS`
  marks a job `sent`. A failed call or explicit failure marks `failed`.
- If the AMI response is lost after submission, the status stays `queued` with
  `submission_unconfirmed`; the adapter intentionally neither retries nor
  removes staged files. Investigate the PBX before retrying or purging files.
- Completed jobs automatically clean up their staged files. If cleanup fails,
  the optional `onCleanupFailure(jobId)` callback reports an opaque job ID.
  Operators should still audit the staging directory for orphaned files.
- Statuses live **in memory**. Loxep must persist them (including final
  confirmations) and decide its retention, recovery, and retry policies.
- The transport's `availability()` checks AMI responsiveness, *not* whether
  the phone is paired, its battery is charged, or the cellular network will
  support fax tones.
- No auto-cancel on AbortSignal or disconnection: an initiated phone call may
  continue after the client loses contact. Never assume it is safe to retry
  without examining status.

The most important next test is a real Asterisk+SpanDSP transmission over
Bluetooth to a controlled receiving fax endpoint. Cellular voice codecs may
defeat in-band fax even when voice calls work.
