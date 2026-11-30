# @formless63/unraid-client

A read-only client for the [Unraid API](https://docs.unraid.net/API/) (GraphQL): the host, the array and its
disks, and Docker containers.

```ts
import { createUnraidClient, unraidArrayHealth } from '@formless63/unraid-client';

const nas = createUnraidClient({ baseUrl: 'https://nas.example.com', apiKey });
const { value: host } = await nas.readHost();
const { value: array, issues } = await nas.readArray();
console.log(host.hostname, array.state, unraidArrayHealth(array, issues));
const { value: containers } = await nas.listContainers();
```

## API

- `readHost()`: id, hostname, server time, boot time, Unraid, API and kernel versions, hardware.
- `readArray()`: state, capacity, the parity check, and every disk (parity, data, then cache). Sizes and
  counts that the schema types as BigInt are decimal strings.
- `listContainers()`: names, image, state, status text, auto-start, update flags and ports.
- Each read resolves `{ value, issues }`: GraphQL can return data and errors together, and `issues` lists the
  errors as a known `code` and the known field names of their `path`. Messages are never kept.
- `unraidArrayHealth(array, issues?)`: `failing` for a disk that is not `DISK_OK` (empty `DISK_NP` slots
  excepted), a disk with errors, or a failed parity check; `degraded` when the array is not started, a check is
  running or paused, or the read had issues; otherwise `ok`.
- `UNRAID_QUERIES` are the only documents sent. They are queries; no mutation (start, stop, reboot, ...) exists.

## Errors

Every failure is an `UnraidError` (a `ProviderError`) with `kind`, `status` and `operation`
(`host.read`, `array.read`, `containers.list`).

- A read with no usable data is classified by its GraphQL codes: `UNAUTHENTICATED` is `unauthorized`,
  `FORBIDDEN` is `forbidden`, validation codes are `invalid_request`; `detail` holds the counts, codes and paths.
- A redirect is refused (`detail.redirectRefused`); where it pointed is not kept.
- More than `maxItems` disks or containers (default 500) is `invalid_response`, as is an answer over
  `maxResponseBytes` (default 1 MiB).

## Credential safety

The API key is sent only in the `x-api-key` header. https is required (`allowLoopbackHttp` exists for local
mocks), redirects are refused, and errors hold no headers, URLs, bodies or GraphQL messages.

TLS verification is never weakened, and the client refuses to send the key at all when the process has
turned it off with `NODE_TLS_REJECT_UNAUTHORIZED=0`. A server with a self-signed certificate is trusted
explicitly: pass a `fetch` that uses its CA (in Node, undici's `fetch` with an `Agent` whose `connect` has
`ca`), or use the server's `myunraid.net` certificate.

## Limitations

- Fields follow the API's published schema (`api/generated-schema.graphql`); verified against stubs, not a
  live server. Older API versions without a field fail that read as `invalid_response`.
- Virtual machines, shares, notifications and logs are not read.
