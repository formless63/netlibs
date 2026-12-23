# Releasing

Packages are published to npm by `.github/workflows/release.yml` on every push to `main`: any public
package whose version is not on the registry yet is published, dependencies first, with provenance.
Private packages (`"private": true`) are never published.

A failed publish does not stop the run. Every package that depends on the failed one, directly or through other
packages in this repository, is skipped; the rest are still published. The run ends with a summary of what was
published, failed and skipped (with the failed package behind each skip) and exits non-zero. Fix the cause and
rerun the Release run: it publishes only what is still missing from the registry.

To release a package, raise its `version` in its `package.json` and merge to `main`. Raise the versions of
packages that need its new behaviour at the same time. Before 1.0, a breaking change raises the minor version.

`bun scripts/release.ts` shows what would be published; `--dry-run` also packs and runs `npm publish --dry-run`
(CI does this on every push).

## A new package

npm lets a trusted publisher be set only on a package that already exists, so the maintainer publishes a new
package's first version by hand, without any token. Every later version is published by the workflow through
GitHub's OIDC identity, with provenance. There is no npm token or `NPM_TOKEN` secret, and none should be added:
npm is phasing out tokens that bypass two-factor authentication.

The `@formless63` scope belongs to the npm user `formless63`, which has two-factor authentication on. The
first Release run after a new package merges fails with a 404 for it; that is expected. The run still publishes
the packages that do not depend on the new one and skips those that do. A new package that depends on a failed
one is skipped, not attempted: before publishing it by hand, check that the sibling versions it needs are on npm.

On a machine with this repository at the merged `main`, run this for each new package (or several at once):

```bash
bun run first-publish <name> [<name>...]     # name is the folder under packages/, e.g. ebay-client
```

It skips any package that is already on npm, installs and builds once, packs each tarball into
`artifacts/first-publish/`, logs in once with npm 12, then for each package publishes it, sets the trusted
publisher, and locks publishing access, in that order. npm runs in your terminal and may ask you to approve in
the browser or enter a one-time code at each step. It always logs out at the end and prints a table of what
succeeded. If a step fails, it skips the rest of that package and goes on to the next; the exit code is then
non-zero. It never reads or stores a token and never writes an `.npmrc`.

Then rerun the failed Release run; it publishes any packages that were skipped, or reports nothing to publish.
The first version carries no provenance; later ones do. New versions can take a few minutes to become visible on
the registry.

### By hand

If the script cannot be used, or stopped after the publish step (a rerun skips a package that is on npm), these
are the same steps:

```bash
bun install --frozen-lockfile && bun run build
mkdir -p artifacts/first-publish
cp LICENSE packages/<name>/LICENSE
(cd packages/<name> && bun pm pack --destination ../../artifacts/first-publish)
rm packages/<name>/LICENSE

npx -y npm@12 login                      # approve in the browser
npx -y npm@12 publish ./artifacts/first-publish/formless63-<name>-<version>.tgz --access public
npx -y npm@12 trust github @formless63/<name> --file release.yml --repo formless63/netlibs --allow-publish
npx -y npm@12 access set mfa=publish @formless63/<name>   # only after trust, or the next release fails with 403
npx -y npm@12 logout
```
