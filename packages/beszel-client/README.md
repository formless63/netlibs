# @formless63/beszel-client

A read-only client for a [Beszel](https://beszel.dev) hub: which systems it monitors and whether they are up.

```ts
import { createBeszelClient } from '@formless63/beszel-client';

const beszel = createBeszelClient({ baseUrl: 'https://beszel.example.com', email, password });
await beszel.health();                                     // { httpStatus: 200, message: 'API is healthy.' }
for (const system of await beszel.listSystems()) console.log(system.name, system.status);
await beszel.listSystems({ filter: 'status = "down"' });   // a PocketBase filter, sent verbatim
```

Use an ordinary Beszel user, ideally one with the `readonly` role and the systems you want shared with it. A
PocketBase superuser is never needed and its endpoint is never called.

## API

- `health()` reads `/api/health` without a credential.
- `listSystems({ filter? })` logs in (`POST /api/collections/users/auth-with-password`, the only non-`GET`
  request), then reads `systems` 200 at a time to the end. Each system has `id`, `name`, `host`, `port`, `status`
  (verbatim: `up`, `down`, `paused`, `pending`, or `""`), `updated` and `sharedWithCount`. Metrics are not read.
- Beszel publishes no record schema, so every field but `id` may be null; an unreadable row is left out and
  reported to `onSkipped`.

## The session

The token is kept in memory only. PocketBase treats an expired token as no token, and a guest sees an empty
system list rather than an error, so the client logs in again a minute before the token's `exp` (or after five
minutes for a token it cannot read). A 401 also triggers one fresh login; a second refusal is final.

## Errors

Every failure is a `BeszelError` (a `ProviderError`) with `kind`, `status` and `operation`
(`health.get`, `auth.login`, `systems.list`).

- A wrong email or password (PocketBase answers 400 "Failed to authenticate.") is `unauthorized`.
- PocketBase's `message` is kept, made safe; its `data` (per-field context, keyed by the login identity) is never
  read. A body that is not a PocketBase envelope sets `detail.notEnvelope`; an envelope status that disagrees with
  the HTTP status (a proxy rewrote one) sets `detail.envelopeStatus`.
- A list that has not ended after 25 pages is `invalid_response`, not a partial list.

## Credential safety

The password is sent once per login, in the request body; the token only in the `Authorization` header. Neither
appears in a URL. https is required; `allowHttpHost` permits plain http to chosen hosts, which would send both
unencrypted. Redirects are refused. Errors hold no headers, URLs or bodies, and the password, email and token
are stripped from any provider text.

## Limitations

- Field names other than `id`, `status` and `users` are not documented by Beszel, only observed.
- Paging uses PocketBase's default order; a system added during a long read may be missed until the next one.
- Checked against Beszel's REST guide and PocketBase's source; verified against stubs.
