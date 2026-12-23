# Architecture

## Boundaries

A package exists when someone could want it without the others.

- **Pure logic is separate from I/O.** `domain-intel`, `dns-plan` and `exact-decimal` have no dependencies and
  never touch the network, so a browser or a different client can use them.
- **Contracts are separate from adapters.** `registrar` and the `DnsProvider` interface carry no provider code.
  A new provider is a new package that changes nothing else.
- **One package per provider.** A Namecheap change cannot break a Spaceship user.
- **`provider-http` is the one shared HTTP layer.** It holds the rules that must not
  drift between them: redirects, host guards, size limits, redaction, the error vocabulary, the rate budget.
  `ProviderError` is one class, so `instanceof` works across packages. Request pacing (`/policy`), the XML
  reader (`/xml`) and the system DNS resolver (`/node`) are separate entries; only `/node` imports a Node module.
- **Shared exact decimal arithmetic lives in `exact-decimal`.** The research packages and `ebay-client` build on
  it, each with its own grammar and rounding.

Dependencies point one way: provider → contract/pure → nothing, and provider → `provider-http` → nothing.
Likewise, research packages → `exact-decimal` → nothing, and clients → `provider-http` → nothing.
`zod` (MIT) is the domain packages' only third-party dependency. Official SDKs were not adopted: they would put large generated
types on the public surface to save one header and an envelope.

The editor packages are separate: `editor-renderer` and `editor-react` depend on `editor-core`, and nothing
else here depends on them. Public pages can use `editor-core/model` and `editor-renderer` without loading
Tiptap or ProseMirror; `verify:packages` checks that. `editor-react` previews files with the viewers (through
`viewers` and `viewer-markdown`) and has no viewer of its own; `editor-core` only decides which file names get a
preview, so it stays free of React.

The viewers are separate too. One package per engine weight: installing a PDF viewer does not install a 3D
engine. Format definitions live at a `/definitions` entry that imports no viewer code, and engines load in
effects, so a registry costs nothing until a file is shown. Install `viewer-core` once: its provider is a React
context. `block-diff`, `messy-table`, `file-delivery` and `write-behind` depend on nothing.

## Repository

One monorepo, independent versions. Tests use `bun:test`, or Vitest where they need jsdom
mocks; `scripts/test.ts` picks by import. Also, any package can move to its own
repository: each has its own manifest, README and tests, and `verify:packages` proves each tarball loads alone.

Before 1.0, a breaking change in `provider-http` requires a minor release of everything that depends on it.

## Adding a provider

1. Create `packages/<name>` with `provider-http` and the contract it implements.
2. Subclass `ProviderError`; add a `code` only for provider-specific reasons a caller can act on.
3. Parse every response with a schema; keep only normalized fields.
4. Test with a stubbed `fetch`, assert secrets never appear in errors, and run the conformance kit if there is one.
