# netlibs contributor and agent guide

This is the working agreement for every human contributor and coding agent in this repository. `CLAUDE.md`
points here; nothing else may override it. Read it, then `README.md` and `docs/architecture.md`, before you
change anything.

## What this repository is for

netlibs is a set of small, independent TypeScript libraries, published to npm under `@formless63/*` (MIT).
Each package does one job well enough that a developer who has never heard of the projects it came from would
choose it. The goals, in order:

1. **Independently useful.** Every package works on its own, with its own README, tests and version. No
   package assumes a particular application, database, framework, router, job runner or auth system.
2. **Safe by default.** Clients refuse what would leak credentials or exhaust memory; utilities refuse input
   they cannot handle rather than guessing.
3. **Composed, not duplicated.** Packages build on one another where that is the natural seam, and two
   packages never solve the same problem. A family (DNS, registrars, viewers, editor, fax) shares a contract
   or a core package instead of copying code.
4. **Small surface.** Normalized, typed outputs; no provider types or SDK types leaking through the API.

## Rules that are never broken

- **This repository and every npm tarball are public.** Never add real names, usernames, email addresses,
  phone numbers, private domains, host names, IP addresses, network layouts, account ids, file paths from a
  workstation, or the names of the applications that use these packages. If you need context about a
  consumer, it is in your private instructions, not here.
- **Fixtures and examples are fictional:** `example.com` / `example.net` / `.invalid` / `.test`, RFC 5737
  addresses (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), RFC 3849 for IPv6, phone numbers in the
  reserved `555-0100`..`555-0199` range (e.g. `+1 518 555 0142`). A file captured from a real system must be
  rewritten before it is committed.
- **Synthetic secrets must not look real.** Use values like `synthetic-token-0001`; never a real provider's
  prefix (`ghp_`, `AKIA`, `xoxb-`, `tskey-`, `sk_live_` ...). The secret scanner flags the `synthetic-*` test
  values in some packages; those are known and fine.
- **No credentials anywhere**: not in code, tests, docs, commit messages or CI logs.
- **No tool or origin names.** Tracked files, commits and pull requests never name AI tools, models or vendors,
  and never name the private projects code was taken from.
- **Licences:** new runtime dependencies must be permissive (MIT, ISC, BSD, Apache-2.0, or similar) and
  maintained. Vendored code keeps its notice in `THIRD_PARTY_NOTICES.md`.

## Before you add or change a package

Check what exists. The package map is the tables in `README.md`; read the package's README and `src/index.ts`
before deciding something is missing.

- **Extend before you add.** If the job belongs to an existing package, add it there (additively). A new
  package is justified only when someone could want it without the others.
- **Build on the shared layers** instead of re-implementing them:

| You need | Use |
| --- | --- |
| An HTTP API client | `provider-http` (`createHttpClient`, `ProviderError`, bounded reads, timeouts, rate budget, guarded `redirects`, `isPrivateHost`, `resolveHost` DNS host guard from `provider-http/node`, raw or stream `body`, `normalizeBaseUrl`) |
| Request pacing, cooldowns, response classification | `provider-http/policy` (`classifyStatus`, `claimRequest`, `recordResponse`, operator release; pure, caller-owned state) |
| Reading provider XML | `provider-http/xml` (`parseXml`; bounded, refuses DTDs and custom entities) |
| Exact decimal money arithmetic | `exact-decimal` (`decimalGrammar`, exact add and compare, named rounding, `bigint` minor units) |
| DNS records, diffs or change plans | `dns-plan` (`DnsRecord`, `DnsProvider`, `diffRecords`, `planChanges`) |
| A registrar adapter | `registrar` (contract and `registrar/testing` conformance kit) |
| Domain name, status or expiry logic | `domain-intel` |
| A file viewer | `viewer-core` (sources, adapters, registry) plus one `viewer-*` package per engine; register it in `viewers` |
| Rich documents | `editor-core` (`/model` has no Tiptap), `editor-renderer` to display, `editor-react` to edit |
| Redacting secrets from JSON | `json-redact` (`provider-http`'s `safeProviderText` is only for provider error text) |
| PDF form fields | `forms-pdf` |
| Asterisk Manager Interface | `ami-asterisk` |

- **Known boundaries** (keep them; do not merge or blur):
  - `viewer-markdown` renders arbitrary Markdown files; `editor-core` imports Markdown into its document
    model. Different jobs.
  - `file-delivery` decides how a server sends an upload (headers, sandbox, inline or attachment);
    `viewer-media` decides how a browser shows it.
  - `fax` draws its own cover page with `pdf-lib`; filling existing AcroForms belongs in `forms-pdf`.
  - `write-behind` tracks what in-memory state is stored; the editor's save state is a separate,
    conflict-aware machine and does not use it.
  - `editor-react` has no viewers of its own: previews come from `viewers`.
- **Dependencies point one way.** Provider package → contract or pure package → nothing, and provider →
  `provider-http` → nothing. React packages depend on core packages, never the reverse. No cycles. A pure or
  core package never gains a heavy dependency to serve one consumer: make it optional (subpath export or
  optional peer) or put it in the package that needs it.
- If two packages overlap, fix it: move the shared part into the lower package, re-export from the old place
  for compatibility, and say so in both READMEs.

## Package design rules

- ESM only, Node 22 or later, also works under Bun. Strict TypeScript: `exactOptionalPropertyTypes`,
  `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly` (no enums, namespaces or parameter
  properties). Source imports use explicit `.ts` extensions; builds go to `dist/`.
- No environment variables, global state, logging, storage, scheduling or hidden retries. The caller passes
  configuration and owns those concerns; offer callbacks (`onSkipped`) or hooks where needed.
- Every public function takes an `AbortSignal` where it does I/O. Every request has a timeout and a byte limit.
- Server-safe imports: importing a browser package on a server must not touch `window` or load an engine;
  engines load lazily in effects. Heavy engines are optional peers or live behind their own subpath.
- Errors are subclasses of `ProviderError` (clients) or the package's own error class, with a stable `kind`
  and an optional `code` only for reasons a caller can act on. Everything on an error is safe to log: no
  headers, URLs with query strings, bodies, credentials or `cause`.
- Outputs are normalized and typed. `null` means "not stated by the source". Money is exact (strings or
  `bigint`, never floats).
- Read-only by default. Write operations are explicit, documented and never retried automatically.

### API clients in particular

https only (`allowLoopbackHttp` / `allowHttpHost` are explicit opt-ins), redirects refused or checked hop by
hop, credentials only in headers (or where the API leaves no choice, documented) and scrubbed from any
provider text that reaches an error, responses parsed with `zod`, lists read to the end or failed loudly,
shared logins and token refresh (no login storms), rate budgets that the caller can share. Test with a
stubbed `fetch`, and assert in tests that no secret appears in errors, URLs or results.

## Adding a package

1. Copy the shape of a similar package: `package.json` (name, version `0.1.0`, description, keywords,
   `license`, `repository` with `directory`, `homepage`, `bugs`, `type: module`, `engines`, `files`,
   `exports`, `publishConfig: { access: public }`, dependencies on siblings as `workspace:^` (the editor and
   viewer families use `workspace:*`, which packs as an exact version), third parties pinned as the neighbours do), `tsconfig.json`, `src/`, `test/`, `README.md`.
2. Register it: the right build list in the root `package.json` (`build`, `build:viewers` or `build:editor`),
   `tsconfig.json` (or `tsconfig.editor.json` / `tsconfig.browser-test.json`) paths and test includes, and the
   right table in `README.md`. Vendored code goes in `THIRD_PARTY_NOTICES.md`.
3. README: what it is for, a short usage example, errors, credential safety (for clients), limitations,
   "experimental" if behaviour has not been verified against the real system.
4. Run `bun run ci`. It must pass, including `verify:packages`, which installs every tarball alone in a clean
   directory.

## Tests and commands

```bash
bun install
bun run build            # project references and stylesheets
bun run typecheck
bun run test             # bun:test files with Bun, the rest with Vitest (scripts/test.ts picks by import)
bun run test:browser     # Playwright suite for the viewers (Chromium)
bun run ci               # typecheck, tests, examples, clean-install verification of every package
bun run playground       # editor playground on http://localhost:5173
bun scripts/release.ts   # what a release would publish
```

Tests need a build first (`bun run test` does it). Use `bun:test` unless a test needs jsdom mocks. Browser
fixtures are generated by `bun run fixtures`. Installing Playwright browsers prunes other cached versions on
a shared machine; install with this repository's pinned Playwright only.

## Versions and releases

Read `docs/releasing.md`. In short:

- Semantic versions, independent per package. Before 1.0 a breaking change raises the minor version, and
  anything that depends on a changed package and needs the change gets a release too. Sibling dependencies
  pack as the sibling's current version: `workspace:^` as a caret range, `workspace:*` exact, so a dependent of a
  `workspace:*` sibling must be released whenever that sibling is.
- Raise the version in the pull request that changes the package; CI runs a release dry run.
- **Merging to `main` publishes.** `.github/workflows/release.yml` publishes every version not yet on npm,
  dependencies first, with provenance (trusted publishing). Merge only when the maintainer has asked for it
  and every check has passed (`gh pr checks <n>` exits 0); never merge with a failing or pending check.
- A brand-new package needs one-time setup on npm by the maintainer (`docs/releasing.md`, "A new package"): a
  first publish by hand without any token, then a trusted publisher, then locked publishing access, in that
  order; `bun run first-publish <name>` does all three. Tell the maintainer when a pull request adds a package. Never add an npm token or `NPM_TOKEN` secret.
  npm limits how fast new packages can be created, and new versions take a couple of minutes to install.
- Never unpublish, deprecate, or change npm settings yourself.

## Git workflow

- Work on a branch from an up-to-date `main` (other sessions push here too: `git fetch` first). Small,
  focused commits with plain messages.
- Before pushing, scan your changes: `git diff origin/main...` for anything in "Rules that are never broken",
  and `docker run --rm -v "$PWD:/r:ro" ghcr.io/gitleaks/gitleaks:latest git /r --log-opts="origin/main..HEAD"`.
- Open a pull request; do not push to `main` directly, force-push, or rewrite published history.
- Keep the docs true: READMEs, `docs/`, and this file when a rule or layout changes.

## Writing

Plain, short sentences. Say what a thing does and what it refuses. No marketing language, no references to
the applications that use the packages, no planning ids.
