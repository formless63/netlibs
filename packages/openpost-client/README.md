# @formless63/openpost-client

A typed client for the [OpenPost](https://github.com/getopenpost/openpost) v1 REST API: list accounts, upload
media, and create, validate, schedule and publish posts. **Experimental:** built from the API description and
source of OpenPost v9.26.0 and tested with a stubbed `fetch`; not run against a live server.

```ts
import { openAsBlob } from "node:fs";
import { createOpenPostClient } from "@formless63/openpost-client";

const openpost = createOpenPostClient({ baseUrl: "https://openpost.example.com", token });
const workspaceId = "ws-0001";

const file = await openAsBlob("photo.png");
const session = await openpost.createUploadSession({ workspaceId, filename: "photo.png", mimeType: "image/png", size: file.size });
let mediaId = session.mediaId;
if (!session.deduped) {
  await openpost.uploadMedia(session, file);
  const media = await openpost.waitForMedia(session.mediaId, { workspaceId, deadline: Date.now() + 10 * 60_000 });
  mediaId = media.id;
}

const draft = await openpost.createPublication(
  { workspaceId, title: "Launch day", contentProfile: "image_post", sourceText: "It is live.", socialAccountIds: ["acc-0001"], media: [{ mediaId }] },
  { idempotencyKey: "launch-day-draft" }
);
const check = await openpost.validatePublication(draft.id);
if (check.valid) {
  await openpost.publishPublicationNow(draft.id, draft.revision, { idempotencyKey: "launch-day-publish" });
}
```

`baseUrl` is the site's address; `/api/v1` is added. `token` is an OpenPost API token, with read and change
access for writes.

Other options: `timeoutMs` (30 s), `uploadTimeoutMs` (10 min), `maxResponseBytes`, a shared `rateBudget` and
`fetch`.

## Calls

| Method | Request | Writes |
| --- | --- | --- |
| `health()` | `GET /health` | no |
| `listAccounts(workspaceId)` | `GET /accounts` (not paged by the API) | no |
| `createUploadSession(input)` | `POST /media/upload-session` | yes |
| `uploadMedia(session, bytes)` | `PUT` to the session's target | yes |
| `completeUpload(mediaId, { workspaceId })` | `POST /media/upload-session/{id}/complete`, once | yes |
| `waitForMedia(mediaId, { workspaceId, deadline })` | the same, repeated | yes |
| `createPublication(input)` | `POST /publications` | yes |
| `validatePublication(id)` | `POST /publications/{id}/validate` | no |
| `schedulePublication(id, expectedRevision)` | `POST /publications/{id}/schedule` | yes |
| `publishPublicationNow(id, expectedRevision)` | `POST /publications/{id}/publish-now` | yes |
| `getPublication(id)` | `GET /publications/{id}` | no |

Every call takes a `signal`. Results use this package's own names; `null` means the server did not say.

- **Uploads.** A large file may still be verifying: `completeUpload` then answers `{ state: "pending",
  retryAfterMs }`. `waitForMedia` is the only call that sleeps. It waits as long as the server asks (at least
  1 s, 5 s when it does not say) and gives up with code `media_pending` once the next try would pass the
  deadline.
- **Accepted is not published.** `schedulePublication` and `publishPublicationNow` queue the work. Read the
  publication later for each rendition's `status`, `externalUrl` and `error`.
- **Invalid is an answer.** `validatePublication` returns `valid: false` with the issues.

## Writes and retries

Nothing is retried. Every `POST` carries an `Idempotency-Key`, and so does an upload to the OpenPost server
itself; external storage gets only the headers OpenPost returned. Pass your own `idempotencyKey` for anything
you may repeat. When the client generated it and the call failed, it is in `error.detail.idempotencyKey`:
**after a timeout or a dropped connection a write may have happened**, so repeat it only with the same key and
the same input, or read the publication first. Publishing twice with two keys can post twice.

## Errors

Every failure is an `OpenPostError`, a `ProviderError` with `kind`, `status`, `providerCode` (OpenPost's
problem code), `retryAfterMs` and, when the server sent one, `detail.requestId`. `code` is set when there is
something to do about it:

| `code` | Meaning |
| --- | --- |
| `revision_conflict` | The publication changed. Read it again, compare, resubmit with the new `revision`. |
| `validation_failed` | Refused as invalid. |
| `invalid_lifecycle_state` | The publication cannot take that command now. |
| `provider_readiness` | A destination is not ready to publish. |
| `workspace_access_denied`, `workspace_role_required`, `account_not_granted` | The token may not do this. |
| `media_pending` | `waitForMedia` reached its deadline; the upload may still finish. |

## Credential safety

- https only. `allowLoopbackHttp` and `allowHttpHost` are explicit opt-ins. Redirects are refused.
- The token is sent in the `Authorization` header to the origin of `baseUrl` only. An absolute upload URL
  gets the headers OpenPost returned for it and nothing else, and one that contains the token is refused.
- Errors hold no token, URL, request or response body, or server prose, so no post content either.
- **Results are not errors.** An upload session's `url` can be a signed credential, and publications,
  validation issues and rendition errors contain post text or server text. Take care before logging them.

## Limitations

- An absolute upload URL must be https (or an allowed http host) on a public host, unless it has the origin of
  `baseUrl`. Storage on a private address or name is refused. The check is on the name; it does not resolve
  DNS.
- One `PUT` per file. Multipart uploads, which OpenPost needs above 5 GB, are not supported.
- A `ReadableStream` has no declared length, which some storage services refuse. Pass a `Blob` or bytes.
- Publications are created with canonical text, media and per-account renditions. Canonical segments, thread
  and mention settings on segments, and repost rules are not exposed, and a publication cannot be updated,
  cancelled or deleted here.
- No job polling, workspace listing or other endpoints.
