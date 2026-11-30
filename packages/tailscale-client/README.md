# @formless63/tailscale-client

A typed, read-only client for the [Tailscale API](https://tailscale.com/api): the devices in a tailnet.

```ts
import { createTailscaleClient } from '@formless63/tailscale-client';

const tailscale = createTailscaleClient({
  auth: { type: 'oauth', clientId, clientSecret, scopes: ['devices:core:read'] }
});
for (const device of await tailscale.listDevices()) {
  console.log(device.hostname, device.addresses, device.online ? 'online' : `last seen ${device.lastSeen}`);
}
```

## API

- `createTailscaleClient({ auth, tailnet?, baseUrl?, fetch?, timeoutMs?, maxResponseBytes?, rateBudget?, onSkipped? })`.
  `tailnet` defaults to `-`, the tailnet the credential belongs to; `baseUrl` to `https://api.tailscale.com`.
- `listDevices()`: every device, as `TailscaleDevice`: `id` (`nodeId`, else the legacy id), `legacyId`, `name`
  (MagicDNS), `hostname`, `addresses`, `online` (connected to the control plane), `lastSeen` (null while online),
  `os`, `user`, `authorized`, `tags`, `clientVersion`, `updateAvailable`, `created`, `expires`, `keyExpiryDisabled`.
  Node, machine and lock keys are never copied. A row without an id or with a mistyped field is left out and
  reported to `onSkipped`.
- `getDevice(id)`: one device, or `null` when Tailscale does not know the id.
- `probe()`: `{ authenticated, deviceCount }`. Tailscale has no whoami, so this lists devices. A refused
  credential resolves with `authenticated: false`; anything else rejects.
- Every call takes `{ signal }`.

### Credentials

- `{ type: 'token', token }`: an API access token from the admin console. It is sent as HTTP Basic auth (the token
  as user name), and **it expires** after the 1 to 90 days chosen when it was made, with no renewal. Expect
  `unauthorized` then; a new token is the only fix, so the client does not retry.
- `{ type: 'oauth', clientId, clientSecret, scopes? }`: an OAuth client. The client exchanges it for an access
  token (valid for an hour) at `POST /api/v2/oauth/token`, keeps that token in memory, exchanges again a minute
  before expiry, and once more if Tailscale refuses the token with 401. Concurrent calls share one exchange.
  This is the better fit for unattended use.

The device scopes Tailscale offers also allow changes: give the credential a read scope such as
`devices:core:read`. This client only reads (its only non-GET request is the token exchange), but the scope is
what limits the credential.

## Errors

Every failure is a `TailscaleError` (a `ProviderError`) with `kind`, `status`, `operation` (`devices.list`,
`devices.get`, `oauth.token`) and `retryAfterMs`. Tailscale's `{"message": ...}` text is included in the message.
401 is `unauthorized`, 403 `forbidden` (often a missing scope), 404 `not_found`, 429 `rate_limited`, 5xx
`unavailable`. An answer that is not JSON or not a device list is `invalid_response`.

## Credential safety

Credentials travel only in the `Authorization` header and, for OAuth, in the body of the token exchange; never in a
URL. Redirects are refused and https is required (loopback http with `allowLoopbackHttp`). Errors hold no headers,
URLs, bodies or causes, and provider text in them has the token, client secret and current access token removed.
Nothing is logged or stored.

## Limitations

- Devices only: no routes, ACLs, keys, users, DNS or settings, and no writes.
- Tailscale publishes no rate limit; the default local budget (8 burst, 2 per second) is a guess at politeness.
- Paths and fields follow Tailscale's API reference and its Go client; not run against a live tailnet here.
