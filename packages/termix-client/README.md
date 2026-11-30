# @formless63/termix-client

A typed, read-only client for the API of [Termix](https://github.com/Termix-SSH/Termix), a self-hosted SSH
manager: its SSH hosts with their status, and the active terminal sessions.

```ts
import { createTermixClient } from '@formless63/termix-client';

const termix = createTermixClient({ baseUrl: 'https://termix.example.com', username, password });
for (const host of await termix.listHosts()) console.log(host.name, host.ip, host.online);
const sessions = await termix.listSessions();
```

## API

- `createTermixClient({ baseUrl, username, password, fetch?, timeoutMs?, maxResponseBytes?, rateBudget?,
  allowLoopbackHttp?, allowHttpHost?, onSkipped? })`. `baseUrl` is the one origin Termix is served from.
- `listHosts()`: `GET /host/db/host` merged with `GET /status`: `id`, `name`, `ip`, `online` (null when the status
  map has nothing readable for the host) and `lastSeenAt` (null while online). Nothing else from a host record is
  copied, so stored host credentials never reach the result.
- `listSessions()`: `GET /open-tabs/active-sessions`: the caller's own sessions and those shared with it, with
  `sessionId`, `hostId`, `hostName`, `isConnected`, `createdAt` (epoch ms), `isOwnSession`, `sharedByUsername`,
  `permissionLevel`.
- `probe()`: logs in if needed and reads `/users/me`: `{ authenticated, rejectedStatus }`. `rejectedStatus` is 401
  for a wrong password, 403 when the instance has password login turned off. Anything else rejects.
- Every call takes `{ signal }`. An unreadable list row is left out and reported to `onSkipped`.

The only request that is not a GET is the login. The client has nothing that opens a terminal, runs commands, or
touches tunnels, files, containers, services, credentials or sharing.

## Login

`POST /users/login` with the username and password. When its answer carries a `token`, that JWT is used; otherwise
the session cookie it set is sent to `GET /users/me/token` for one. Later calls send `Authorization: Bearer`. The
token is kept in memory and one login is shared between concurrent calls. A refused token is replaced once: after
401, or after 403 when the token was an older one. A login costs 2 rate-budget tokens (default budget 8 burst,
2 per second).

## Errors

Every failure is a `TermixError` (a `ProviderError`) with `kind`, `status`, `operation` (`hosts.list`,
`hosts.status`, `sessions.list`, `auth.login`, …) and `code`:

- `code: 'password_login_disabled'`: the login was refused with 403. The instance is SSO-only; no password fixes it.
- `code: 'no_token'`: the login was accepted but no token could be had (`invalid_response`).

Termix's `message` (or `error`) text is included. An answer that is not JSON, or a host or session list in an
unknown shape, is `invalid_response`.

## Credential safety

The password is sent only in the login body, the token only in the `Authorization` header and the login cookie
only to `/users/me/token`; none ever in a URL. Redirects are refused. https is required: allow http for a loopback
host with `allowLoopbackHttp`, or for other hosts with `allowHttpHost`, knowing the password then crosses that
network in clear text. Errors hold no headers, URLs, bodies or causes, and provider text in them has the password,
token and cookie removed.

## Limitations

- Termix's OpenAPI document gives no schema for hosts or the status map, so `name`, `ip` and the status fields
  (a boolean, a `connected`/`online` flag, or an `online`/`offline` word, plus a last-checked time) are read
  defensively. Sessions follow the documented schema.
- Accounts that need a second factor (TOTP) at login are not supported.
- Not run against a live instance here.
