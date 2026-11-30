# @formless63/dockhand-client

A typed client for the API of Dockhand, a self-hosted Docker manager: environments,
containers, stacks and pending image updates, and adding or changing environments.

```ts
import { createDockhandClient } from '@formless63/dockhand-client';

const dockhand = createDockhandClient({ baseUrl: 'https://dockhand.example.com', username, password });
for (const environment of await dockhand.listEnvironments()) {
  const stacks = await dockhand.listStacks(environment.id);
  console.log(environment.name, stacks.map((s) => `${s.name} ${s.runningContainerCount}/${s.containerCount}`));
}
```

## API

- `createDockhandClient({ baseUrl, username?, password?, fetch?, timeoutMs?, maxResponseBytes?, rateBudget?,
  allowLoopbackHttp?, allowHttpHost?, onSkipped? })`. `baseUrl` may end in `/api`. Omit both `username` and
  `password` when Dockhand runs without authentication.
- `probeSession()`: `{ authenticationEnabled, authenticated }`, without logging in. An unreadable answer reports
  authentication as enabled.
- `listEnvironments()`: the Docker hosts Dockhand manages (Dockhand calls them environments). TLS material and the
  Hawser agent token are reported only as `tlsConfigured` and `hawserConfigured`, never read.
- `listContainers(environmentId, { includeStopped = true })`: state, status line, ports, restart count, networks,
  health, creation time, and the Compose project and service labels (no other labels, no environment variables).
- `listStacks(environmentId)`: status (verbatim), source type, container count and running count.
- `listPendingUpdates(environmentId)`: what Dockhand's own scheduled check found. Starts no check, pulls nothing.
- Every call takes `{ signal }`. Lists accept both the bare-array and the wrapped shapes Dockhand documents; an
  unreadable row is left out and reported to `onSkipped`.

### Writes

Two, both on Dockhand's inventory of hosts: nothing runs on a host.

- `createEnvironment(input)`: `POST /api/environments`. **Not idempotent**: after an ambiguous failure, list
  environments before trying again.
- `updateEnvironment(id, changes)`: `PUT /api/environments/{id}` with only the given fields. Resolves `null` when
  Dockhand applied it but answered without the record.

`connectionType` must be one of `socket`, `direct`, `hawser-standard`, `hawser-edge`, and at most 10 labels are
allowed; both are checked before any request. `tlsCa`, `tlsCert`, `tlsKey` and `hawserToken` are write-only.
The client has nothing that starts, stops, removes, deploys, pulls, or opens a shell or logs.

## Sessions

Dockhand authenticates with a session cookie (`dockhand_session`) from `POST /api/auth/login`. The client logs in on
first use, keeps the cookie in memory, and shares one login between concurrent calls. A refused session is replaced
once: after 401, or after 403 when the session was an older one. A 403 straight after a login is a permission refusal
and is not retried, because Dockhand locks an account out after five failed logins. A login costs 4 rate-budget
tokens (default budget 8 burst, 2 per second) so failing logins stop locally first.

## Errors

Every failure is a `DockhandError` (a `ProviderError`) with `kind`, `status`, `operation` (`environments.list`,
`containers.list`, `auth.login`, …) and `code`:

- `code: 'login_locked_out'`: a 429 on the login. Wait out the lockout (5 to 60 seconds); retrying sooner extends it.
- `code: 'no_session_cookie'`: the login was accepted but set no cookie (`invalid_response`).

Dockhand's `error` text is included; its `details` text is not, since it can echo submitted values such as a TLS key
(`detail.detailsOmitted` says it was there). An answer that is not JSON or not the expected shape is
`invalid_response`.

## Credential safety

The password is sent only in the login body, the session only in the `Cookie` header; neither ever in a URL.
Redirects are refused. https is required: allow http for a loopback host with `allowLoopbackHttp`, or for other
hosts with `allowHttpHost` (e.g. `isPrivateHost` from `@formless63/provider-http`), knowing the password then
crosses that network in clear text. Errors hold no headers, URLs, bodies or causes, and provider text in them has
the password and session removed.

## Limitations

- Dockhand publishes no schema and no version; fields are read defensively. The cookie name and the container and
  stack fields were observed on a running instance; other fields follow Dockhand's documentation.
- Lists are single requests: Dockhand documents no paging for them.
- No API keys: Dockhand documents only session login.
