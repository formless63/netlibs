# @formless63/gatus-client

A read-only client for the [Gatus](https://github.com/TwiN/gatus) HTTP API.

```ts
import { createGatusClient, gatusEndpointKey } from '@formless63/gatus-client';

const gatus = createGatusClient({ baseUrl: 'https://status.example.com', username, password });
const { mode } = await gatus.probeConfig();          // 'direct' or 'oidc'
if (mode === 'direct') {
  for (const endpoint of await gatus.listEndpointStatuses()) console.log(endpoint.key, endpoint.success);
} else {
  const key = gatusEndpointKey('core', 'Web');        // 'core_web'
  console.log(await gatus.endpointUptime(key, '24h')); // { key, duration, uptime: 0.9876 }
}
```

## API

- `probeConfig()` reads `/api/v1/config` (no credential) and reports `mode`: `direct` when the status list can be
  read (no `security` block, or Basic auth), `oidc` when Gatus uses OIDC. It is never cached: Gatus reloads its
  configuration while running.
- `health()` reads `/health` (no credential). A `DOWN` answer (HTTP 500 with a JSON body) resolves with
  `status: 'DOWN'`; a body that is not Gatus's rejects.
- `listEndpointStatuses({ page?, pageSize? })` probes, then reads `/api/v1/endpoints/statuses` with Basic auth when
  configured. Each endpoint is reduced to its newest result: `success`, `httpStatus`, `observedAt` and
  `errorCount` (failed-condition text is not kept: it can quote the monitored service). `page` and `pageSize`
  page through each endpoint's result history, not through endpoints; every endpoint is always returned.
- `endpointUptime(key, duration)` (a fraction from 0 to 1) and `endpointResponseTime(key, duration)` (whole
  milliseconds) read routes that need no credential in any security mode. `duration` is `30d`, `7d`, `24h` or `1h`.
- `gatusEndpointKey(group, name)` builds Gatus's key: each part trimmed, lower-cased, with `/ _ . , space # + &`
  turned into `-`, joined by `_`.

Every request is a `GET`. Nothing here can push external endpoint results or change Gatus.

## Errors

Every failure is a `GatusError` (a `ProviderError`) with `kind`, `status` and `operation`
(`config.get`, `health.get`, `endpoints.statuses`, `endpoints.uptime`, `endpoints.responseTime`).

- `listEndpointStatuses` in OIDC mode throws `kind: 'forbidden'`, `code: 'oidc_required'`, without a request: OIDC
  admits browser sessions only, so no server-side reader can pass it. Read the per-endpoint routes instead.
- Gatus's plain-text (or `{"error": ...}`) refusal text is kept in the message, made safe.
- A success answer in the wrong shape (not JSON, not a list, not a number) is `invalid_response`.

## Credential safety

The username and password are sent only as an `Authorization: Basic` header, and only to the status list:
never to the config, health or per-endpoint routes, and never in a URL. https is required; `allowHttpHost`
(for example `isPrivateHost` from `provider-http`) permits plain http to chosen hosts, at the cost of sending
Basic auth unencrypted. Redirects are refused. Errors hold no headers or URLs, and the password and encoded
header value are stripped from any provider text.

## Limitations

- An open Gatus and one with Basic auth look the same to `probeConfig`; only OIDC is distinguishable.
- Status rows Gatus appends from remote instances are returned as they come.
- Routes, shapes and the security model were read from the Gatus source (v5.36); verified against stubs.
