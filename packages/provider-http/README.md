# @formless63/provider-http

Plumbing for API clients: safe requests, safe errors, rate budgets. No dependencies.

```ts
import { createHttpClient, createRateBudget, kindFromStatus } from "@formless63/provider-http";

const http = createHttpClient({
  provider: "Acme",
  baseUrl: "https://api.acme.example/v1",
  headers: { authorization: `Bearer ${token}` },
  secrets: [token],
  rateBudget: createRateBudget({ provider: "Acme", capacity: 5, refillPerSecond: 1 })
});

const result = await http.request({ operation: "things.list", path: "/things", query: { page: 1 } });
if (result.status !== 200) {
  throw http.error({
    kind: kindFromStatus(result.status),
    message: `Acme refused: ${http.safeText(result.text)}`,
    status: result.status,
    retryAfterMs: result.retryAfterMs
  });
}
const body = result.json();
```

`request` resolves for any HTTP status and rejects only without a usable response: `timeout`, `aborted`,
`unavailable`, `rate_limited` (local budget) or `invalid_response` (a success answer that is too large). An
error answer that is too large resolves with its status and an empty `text`. Redirects are refused unless
you pass `redirects`.

**Changed in 0.2.2:** a `path` that would change the host, such as `.example.net` or `@example.net` after a base
URL without a path, is refused as `invalid_input` before anything is sent. Earlier versions sent the request,
with its credentials, to that host.

Also exported: `normalizeBaseUrl`, `isPrivateHost` (address literals outside public unicast, and local names; it does not resolve DNS),
`isPublicHost` (resolves the name too), `isLoopbackHost`, `isAddressLiteral`,
`parseRetryAfter`, `safeProviderText`, `readBounded`, `sleep`.

`retryable` means the request might succeed later. It does not mean repeating a write is safe.

## Redirects

`redirects: { maxRedirects: 5 }` makes the client follow redirects itself, one at a time. Each new address must
be https (`allowLoopbackHttp` and `allowHttpHost` still apply), without embedded credentials, and on a public
host; `resolveHost` is applied too when given. A private host is accepted only while redirects stay on an
origin the request already reached, and a loopback one only when the base URL is itself on loopback with
`allowLoopbackHttp`.

- **Another origin** (scheme, host or port) gets only `accept`, `accept-language`, `range` and `user-agent`.
  Every other header is dropped, whether or not it looks like a credential, and does not come back later in
  the chain. An address that contains one of the client's `secrets` is refused.
- **Writes are not repeated.** Only GET and HEAD follow every redirect. For other methods, 303 becomes a GET
  without the body, and 307 or 308 repeats the request on the same origin only, never with a stream body.
  Anything else is refused.
- One timeout covers the whole chain, and one rate budget token pays for it.
- Browsers hide where a redirect goes, so there every redirect is refused (`opaque_redirect`).

A refusal is an error with `detail.refused`: `invalid_url`, `not_https`, `private_host`, `credentials`,
`write`, `too_many_redirects` or `opaque_redirect`. Its `kind` is `invalid_response` for a redirect, with the
redirect's status, and `invalid_input` when the request's own address was refused and nothing was sent.

## Checking where a host name points (`/node`)

```ts
import { resolveHost } from "@formless63/provider-http/node";

const http = createHttpClient({ provider: "Acme", baseUrl: customerUrl, redirects: {}, resolveHost });
```

With `resolveHost`, each request and each redirect resolves the host name first, and is refused unless every
IPv4 and IPv6 address is public. That includes the base URL, so leave it out for a server on your own network.
A name that cannot be resolved is `unavailable`; nothing is sent.

The resolver is something you pass in, so the main entry imports no Node module and still loads in browsers and
other runtimes. `/node` holds one built on the system resolver. Elsewhere, pass any
`(hostname, { signal }) => Promise<string[]>` that returns all A and AAAA addresses. `isPublicHost(hostname,
{ resolveHost })` runs the same check on its own.

**This does not stop DNS rebinding.** The check happens before the connection, and `fetch` resolves the name
again when it connects. A hostile DNS server can answer with a public address first and a private one next. To
close that gap, connect only to checked addresses (a `fetch` whose connector uses a checking lookup), or block
private ranges with an egress policy.

## Base URLs with a query string

`allowBaseUrlQuery: true` accepts a base URL such as `https://api.acme.example/v1?key=...` and sends its
parameters with every request. A parameter in a request's `query` replaces one of the same name; `null` and
`undefined` leave it alone. They are not added to redirects. `http.baseUrl` omits them, and values of 8
characters or more are treated as `secrets`; list a shorter credential in `secrets` yourself. Prefer a header
where the API accepts one, because URLs end up in logs.

## Uploads and requests to other origins

```ts
import { openAsBlob } from "node:fs";

await http.request({ operation: "files.put", method: "PUT", path: "/files/1", body: bytes, contentType: "image/png" });

// A presigned URL on another origin: none of the client's headers or base URL parameters are sent.
await http.request({
  operation: "files.upload",
  method: "PUT",
  url: presignedUrl,
  body: await openAsBlob("photo.png"),
  contentType: "image/png"
});
```

- `body` is a string, `Uint8Array`, `ArrayBuffer`, `Blob` or `ReadableStream`, sent as is. `contentType`
  replaces any `content-type` header. A string needs one; bytes and streams may go without.
- A stream is sent with `duplex: "half"` and without a declared length, which some storage services refuse.
  A `Blob` has a length, and one from `openAsBlob` is not read into memory.
- The timeout covers the upload too: give a client that sends large files a larger `timeoutMs`.
- `url` must be https on a public host, or on the base URL's own origin; the guards, timeout, response limit
  and rate budget apply as usual. Only the `headers` of that request are sent.
- Nothing is retried. After a timeout or a dropped connection, a write may have happened.
- A custom `fetch` for a client that uses `body` should be a `RawFetchLike`. `FetchLike` describes JSON and
  string bodies only.

## Request pacing and response policy (`/policy`)

`@formless63/provider-http/policy` helps a client stay polite to an origin. It classifies what came back,
spaces requests, cools down after throttling or failures, stops for an operator after access denial, and
says when the next request is allowed. Importing it changes nothing for `createHttpClient`: a client gains
cooldowns only if your code consults the policy.

Everything is a pure function over plain JSON state. You pass the clock (`now`, epoch milliseconds), store
the state, hold the lock that makes an update atomic, and schedule any later attempt. Nothing here sleeps,
sets a timer, retries, logs or notifies: transitions return an `event` for you to log or send.

```ts
import {
  claimRequest, classifyError, classifyStatus, createResponsePolicy,
  originOf, recordResponse, repeatAdvice, type OriginStateStore
} from "@formless63/provider-http/policy";

const policy = createResponsePolicy({ minIntervalMs: 2000 });
const origin = originOf("https://api.acme.example/v1");
// Your storage: reads the state (parseOriginState, or createOriginState(origin) when there is none),
// applies the change and writes it back atomically, e.g. in a transaction that locks the origin's row.
declare const store: OriginStateStore;

// 1. Claim a slot against the current state.
const decision = await store.update(origin, (state) => {
  const claim = claimRequest(policy, state, { now: Date.now() }); // read the clock inside the lock
  return { state: claim.state, result: claim.decision };
});
if (!decision.permitted) return decision; // reason, notBefore (null: an operator must act)

// 2. Send outside the lock.
let outcome = null;
let retryAfterMs = null;
try {
  const result = await http.request({ operation: "things.list", path: "/things" });
  outcome = classifyStatus(result.status);
  retryAfterMs = result.retryAfterMs;
} catch (error) {
  outcome = classifyError(error); // null: the request never reached the origin
  retryAfterMs = error?.retryAfterMs ?? null; // ProviderError carries the origin's Retry-After
}

// 3. Record against fresh state: another request may have stored a strike or a review meanwhile.
if (outcome) {
  const { state: next, event } = await store.update(origin, (state) => {
    const recorded = recordResponse(policy, state, outcome, { now: Date.now(), retryAfterMs });
    return { state: recorded.state, result: recorded };
  });
  if (event) log(event);
  if (repeatAdvice("GET", outcome).repeat) schedule(next.blockedUntil ?? next.nextRequestAt);
}
```

| Outcome | From | Default reaction |
| --- | --- | --- |
| `success` | 2xx, 304 | pacing only |
| `throttled` | 429 | 1 min, ×3 per strike, at most 1 h; review from the 3rd strike |
| `access_denied` | 401, 403, 451 | review, 1 h (always review) |
| `server_error` | 5xx, 408, 425 | cooldown, 1 min |
| `timeout` | deadline passed | cooldown, 1 min |
| `network_error` | no connection | cooldown, 1 min |
| `rejected` | other 4xx | none |
| `invalid_response` | 1xx, other 3xx, unusable body | review, 1 h |

Defaults also space request starts to one origin by 1 s (`minIntervalMs`) and do not space scans
(`minScanIntervalMs: 0`). A collector that must be gentler might use
`{ minIntervalMs: 10_000, minScanIntervalMs: 86_400_000, throttle: { cooldownMs: 86_400_000, maxCooldownMs: 604_800_000 } }`.
`createResponsePolicy` accepts a policy read back from storage and refuses unknown fields and out-of-range
values.

- **Retry-After** (seconds or an HTTP date, read against `now`) is honoured when it is longer than the
  policy's cooldown, through the same `parseRetryAfter` as the client.
- **Strikes** count 429s. A failure that arrives while the origin is already cooling down or under review is
  reported with `counted: false` and is not another strike. Success alone never clears strikes: call
  `recordRecovery` when a whole run has succeeded.
- **Review** (`reviewRequired`) blocks every request until an operator acts. `operatorResume` lifts it once
  the cooldown has ended; `releaseCooldown` ends a cooldown early, needs a reason and the state the operator
  saw (it is refused if that changed), and keeps the review unless `liftReview` is set. Both keep the strike
  history, pacing and scan times, so the next 429 escalates from where it left off. `operatorBreak` adds a
  break or a pause and never shortens one.
- **Scans and budgets:** `claimScan` enforces `minScanIntervalMs`; a `RunBudget` (`createRunBudget(n)`, passed
  to `claimRequest`) caps the requests of one run. For a token-bucket rate inside one process, keep using
  `createRateBudget`.
- **Origins** are independent: key state by `originOf(url)`. To cool down a second origin as well (a media
  host and the site it serves), record the outcome on both states.
- **Retryable is not safe to repeat.** `repeatAdvice(method, outcome)` says whether the request might succeed
  later (`retryable`), whether sending it again cannot change anything (`safeToRepeat`: GET, HEAD and OPTIONS
  only), and `repeat` when both hold. A write is never marked safe to repeat, even when idempotent by
  specification: a write that timed out may have happened.
- **Pacing spaces request starts.** `claimRequest` reserves `minIntervalMs` from the claim, and recording a
  response restarts it from then. It does not stop a second request while one is still in flight for longer
  than that: to allow one request at a time per origin, hold your own lock around claim, send and record.
- `OriginStateStore` describes the atomic per-origin update your storage must provide. Record each response
  against state read fresh through it, never against the state you claimed with.
- Stored times never pass `MAX_POLICY_TIME_MS` (the last instant a `Date` can hold), so a huge Retry-After
  ends the cooldown there and every stored time still converts to a `Date`.

What it does not do, on purpose: wait or retry for you, rotate credentials, addresses or identities, solve or
evade challenges, or recover from access denial without an operator. It does not read `robots.txt`: that is
a crawler's concern (fetching, caching and matching rules per user agent) and belongs in a crawler library.
Check it, or any other access rule, before `claimRequest`.

## XML (`/xml`)

A small XML reader for API answers, with no dependencies. `registrar-namecheap` and `ebay-client` use it.

```ts
import { attribute, childElement, childElements, parseXml, XmlParseError } from "@formless63/provider-http/xml";

const root = parseXml('<list><item id="1">Tea &amp; milk</item></list>', { maxBytes: 100_000 });
for (const item of childElements(root, "item")) console.log(attribute(item, "id"), item.text);
```

`parseXml` returns the root element: `name`, `attributes`, `children` and `text` (its direct text, decoded,
not trimmed). It reads elements, attributes, text, CDATA and self-closing tags, and skips comments and
processing instructions. `childElement`, `childElements` and `attribute` match names without regard to case.
`decodeEntities` decodes one piece of text on its own.

- **No DTDs or custom entities.** `<!DOCTYPE>`, `<!ENTITY>` and other declarations are refused. Only the five
  predefined entities and numeric character references are decoded, so nothing is fetched or expanded.
- **Bounded.** `maxBytes` (default 1,000,000, compared with the string's length in UTF-16 code units) and
  `maxDepth` (default 64). Bound the response where you read it too.
- **Errors.** Malformed or refused input throws `XmlParseError`; it is not a `ProviderError`. Its message can
  quote names from the document, so pass it through `safeProviderText` before logging it.
- **Not handled:** namespaces (names are kept as written), validation, DTDs, and writing XML.

