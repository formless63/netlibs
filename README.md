# netlibs

Small, independent TypeScript libraries: domain names, DNS and the APIs around them, file
viewers, a rich-text editor and document utilities. Use one or combine several. ESM, Node 22+ and Bun.

## Domains and DNS

| Package | Use it to | Depends on |
| --- | --- | --- |
| [`rdap`](packages/rdap) | Look up a domain's public registration data | zod, `domain-intel`, `provider-http` |
| [`domain-intel`](packages/domain-intel) | Normalize names and statuses, recognize DNS hosts, detect changes, judge expiry | nothing |
| [`registrar`](packages/registrar) | Share one shape across registrar adapters, and test that they honour it | nothing |
| [`registrar-spaceship`](packages/registrar-spaceship) | Read a Spaceship account | zod, `registrar`, `domain-intel`, `provider-http` |
| [`registrar-namecheap`](packages/registrar-namecheap) | Read a Namecheap account | zod, `registrar`, `domain-intel`, `provider-http` |
| [`dns-plan`](packages/dns-plan) | Compare desired and actual DNS records and plan safe changes | nothing |
| [`cloudflare-dns`](packages/cloudflare-dns) | Read and change Cloudflare DNS | zod, `dns-plan`, `provider-http` |
| [`pangolin-client`](packages/pangolin-client) | Use the Pangolin Integration API | zod, `provider-http` |
| [`purelymail-client`](packages/purelymail-client) | Manage Purelymail mail domains, and plan their DNS records | zod, `dns-plan`, `provider-http` |
| [`provider-http`](packages/provider-http) | Write a safe API client of your own; pace requests and cool down on refusals (`/policy`), read XML (`/xml`), check where a host name points (`/node`) | nothing |

## Hosts and access

| Package | Use it to | Depends on |
| --- | --- | --- |
| [`tailscale-client`](packages/tailscale-client) | List the devices in a Tailscale tailnet | zod, `provider-http` |
| [`dockhand-client`](packages/dockhand-client) | Read Dockhand's Docker environments, containers and stacks, and register environments | zod, `provider-http` |
| [`termix-client`](packages/termix-client) | Read Termix's SSH hosts and active sessions | zod, `provider-http` |

## Monitoring and servers

| Package | Use it to | Depends on |
| --- | --- | --- |
| [`gatus-client`](packages/gatus-client) | Read Gatus endpoint statuses, uptime and response times | zod, `provider-http` |
| [`beszel-client`](packages/beszel-client) | Read which systems a Beszel hub monitors, and whether they are up | zod, `provider-http` |
| [`victoriametrics-client`](packages/victoriametrics-client) | Run PromQL against VictoriaMetrics and LogsQL against VictoriaLogs | zod, `provider-http` |
| [`unraid-client`](packages/unraid-client) | Read an Unraid server's host, array, disks and containers | zod, `provider-http` |

## Storage, delivery and billing

| Package | Use it to |
| --- | --- |
| [`s3-storage`](packages/s3-storage) | Store and stream private S3 objects, sign transfers and verify upload metadata |
| [`smtp-email`](packages/smtp-email) | Send bounded transactional messages over SMTP |
| [`ntfy-sender`](packages/ntfy-sender) | Publish notifications to an ntfy server (experimental) |
| [`openpost-client`](packages/openpost-client) | Upload media and create, schedule and publish posts through an OpenPost server (experimental) |
| [`invoice-ninja-client`](packages/invoice-ninja-client) | Read Invoice Ninja clients and invoices with exact amounts |
| [`ebay-client`](packages/ebay-client) | Search eBay listings and read a user's orders, watch list and won items, with exact amounts (experimental) |

## Utilities

| Package | Use it to | Depends on |
| --- | --- | --- |
| [`json-redact`](packages/json-redact) | Redact secret-named keys before logging or storing JSON | nothing |
| [`exact-decimal`](packages/exact-decimal) | Parse, compare, add, divide and round decimal money strings exactly, with `bigint` minor units | nothing |
| [`recurring-costs`](packages/recurring-costs) | Total recurring prices exactly and project renewal dates | nothing |
| [`market-research`](packages/market-research) | Exchange research tasks and results with researchers or agents, and summarize comparable prices exactly (experimental) | zod, `exact-decimal` |
| [`resale-economics`](packages/resale-economics) | Work out landed costs, fees, break-even prices and realized profit for resale, exactly | `exact-decimal` |
| [`product-extract`](packages/product-extract) | Extract products, variants and offers from storefront HTML and catalog JSON, without fetching | htmlparser2, css-select, `exact-decimal` |
| [`forms-pdf`](packages/forms-pdf) | Inspect, fill and flatten PDF AcroForms (experimental) | pdf-lib |
| [`ami-asterisk`](packages/ami-asterisk) | Connect to the Asterisk Manager Interface and observe events (experimental) | nothing |
| [`fax`](packages/fax) | Validate fax requests, generate covers, and prepare PDF/TIFF pages using optional subpaths (experimental) | pdf-lib for `/pdf` |
| [`fax-asterisk`](packages/fax-asterisk) | Submit TIFF/F faxes through Asterisk; track explicit fax results (experimental) | `fax`, `ami-asterisk` |

## Rich text

| Package | Use it to | Runs in |
| --- | --- | --- |
| [`editor-core`](packages/editor-core) | Define, validate, convert, edit and version documents | Node, Bun, browser |
| [`editor-core/model`](packages/editor-core) | The same model without Tiptap or ProseMirror | anywhere |
| [`editor-renderer`](packages/editor-renderer) | Render documents read-only with React or to HTML | server or client |
| [`editor-react`](packages/editor-react) | Edit documents in React, with file previews from the viewers | browser |

The editor packages need no router, database, auth or Tailwind. They use the Tiptap, CodeMirror and Radix
libraries and share nothing with the domain packages. Guides: [API](docs/editor/api.md),
[TanStack Start](docs/editor/tanstack-start.md), [limitations](docs/editor/limitations.md).

## Documents and files

| Package | Use it to | Depends on |
| --- | --- | --- |
| [`block-diff`](packages/block-diff) | Compare two revisions of a block document by identity, with moves | nothing |
| [`messy-table`](packages/messy-table) | Find headers and typed columns in real-world spreadsheets | nothing |
| [`file-delivery`](packages/file-delivery) | Serve user uploads without letting one run script | nothing |
| [`write-behind`](packages/write-behind) | Know what in-memory state is really stored | nothing |

## File viewers for React

| Package | Formats | Engine |
| --- | --- | --- |
| [`viewer-core`](packages/viewer-core) | none | Sources, adapters, registry, `FileViewer` |
| [`viewer-pdf`](packages/viewer-pdf) | PDF | The browser's viewer, or pdf.js |
| [`viewer-model`](packages/viewer-model) | STL, OBJ, PLY, OFF, 3MF, GLB, glTF | online-3d-viewer, model-viewer |
| [`viewer-ecad`](packages/viewer-ecad) | KiCad boards and schematics, Gerber, Excellon | KiCanvas, tracespace |
| [`viewer-lbx`](packages/viewer-lbx) | Brother P-touch labels | bil-lbx |
| [`viewer-media`](packages/viewer-media) | Images, audio, video, text, sandboxed HTML | the browser |
| [`viewer-markdown`](packages/viewer-markdown) | Markdown, optional Mermaid | react-markdown |
| [`viewers`](packages/viewers) | all of the above | a lazy registry |

Engines load only when a file of that kind is shown, and every import is safe on a server. Guides:
[formats and limits](docs/viewers/formats.md), [integration](docs/viewers/integration.md).

All names are under `@formless63/` on npm, e.g. `npm install @formless63/rdap`. Releases: [docs/releasing.md](docs/releasing.md).

## Composing the domain packages

```ts
import { compareRegistrations, describeChange } from '@formless63/domain-intel';
import { createRdapClient } from '@formless63/rdap';

const rdap = createRdapClient();
const now = await rdap.lookup('example.com');
for (const change of compareRegistrations(previous, now)) console.log(describeChange(change));
```

```ts
import { createCloudflareDns } from '@formless63/cloudflare-dns';
import { diffRecords, planOperations } from '@formless63/dns-plan';

const dns = createCloudflareDns({ apiToken });
const zone = await dns.findZone('example.com');
if (!zone) throw new Error('no such zone');
const ref = { zoneId: zone.zoneId, zoneName: zone.name };
const plan = planOperations(diffRecords(desired, await dns.listRecords(ref)));
await dns.apply(ref, plan);
```

## Shared rules for API clients

- **One error vocabulary.** Every client throws a `ProviderError` subclass with a `kind`
  (`unauthorized`, `not_found`, `rate_limited`, …), `status`, `retryAfterMs` and `retryable`.
- **Errors are safe to log.** They never hold headers, URLs, bodies, causes or credentials. Provider text is
  stripped of secrets, control characters and excess length.
- **Credentials stay put.** Clients that send credentials refuse redirects and require https.
- **Bounded.** Every response has a size limit, every request a timeout, and every call takes an `AbortSignal`.
- **Complete or an error.** A listing is never silently truncated.
- **No hidden retries, storage, scheduling, logging or environment variables.** The application owns those.

## Developing

```bash
bun install
bun run ci               # build, typecheck, test, examples, verify packed packages in clean directories
bun run test:browser     # viewers and file-delivery in Chromium (build the viewer playground first)
bun run playground       # the editor, at http://localhost:5173
bun run pack:all         # ./artifacts/*.tgz
```

Structure and reasons: [docs/architecture.md](docs/architecture.md). MIT licensed; the editor and viewer packages also
carry [third-party notices](THIRD_PARTY_NOTICES.md).
