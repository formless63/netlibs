# Releasing

Packages are published to npm by `.github/workflows/release.yml` on every push to `main`: any public
package whose version is not on the registry yet is published, dependencies first, with provenance.
Private packages (`"private": true`) are never published.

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
first Release run after a new package merges fails with a 404 for it; that is expected.

On a machine with this repository at the merged `main`, using npm 12:

```bash
bun install --frozen-lockfile && bun run build
mkdir -p artifacts/first-publish
cp LICENSE packages/<name>/LICENSE
(cd packages/<name> && bun pm pack --destination ../../artifacts/first-publish)

npx -y npm@12 login                      # approve in the browser
npx -y npm@12 publish ./artifacts/first-publish/formless63-<name>-<version>.tgz --access public
npx -y npm@12 trust github @formless63/<name> --file release.yml --repo formless63/netlibs --allow-publish
npx -y npm@12 access set mfa=publish @formless63/<name>   # only after trust, or the next release fails with 403
npx -y npm@12 logout
```

Then rerun the failed Release run; it should report nothing to publish. The first version carries no
provenance; later ones do. New versions can take a few minutes to become visible on the registry.
