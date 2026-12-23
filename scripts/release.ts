/**
 * Publishes every public package whose version is not on the registry yet,
 * dependencies first. Private packages are skipped.
 *
 *   bun scripts/release.ts            plan only: what would be published
 *   bun scripts/release.ts --dry-run  pack and run `npm publish --dry-run`
 *   bun scripts/release.ts --publish  publish (CI only; see docs/releasing.md)
 *
 * Publishing uses trusted publishing (OIDC), which adds provenance itself. A
 * brand-new package is published once by hand first (docs/releasing.md).
 *
 * A failed publish does not stop the run: packages that depend on the failed one
 * are skipped, the others are still published, and the exit code is non-zero.
 */
import { $ } from 'bun';
import { readdir, rm } from 'node:fs/promises';

const root = new URL('..', import.meta.url).pathname;
const mode = process.argv.includes('--publish') ? 'publish' : process.argv.includes('--dry-run') ? 'dry-run' : 'plan';

type Manifest = { name: string; version: string; private?: boolean; dependencies?: Record<string, string> };
const manifests = new Map<string, Manifest & { dir: string }>();
for (const dir of await readdir(`${root}packages`)) {
  const manifest = (await Bun.file(`${root}packages/${dir}/package.json`).json()) as Manifest;
  manifests.set(manifest.name, { ...manifest, dir });
}

/** Dependencies before dependents. */
const order: string[] = [];
const visit = (name: string, path: string[] = []): void => {
  if (order.includes(name)) return;
  if (path.includes(name)) throw new Error(`dependency cycle: ${[...path, name].join(' -> ')}`);
  for (const dependency of Object.keys(manifests.get(name)!.dependencies ?? {})) {
    if (manifests.has(dependency)) visit(dependency, [...path, name]);
  }
  order.push(name);
};
for (const name of [...manifests.keys()].sort()) visit(name);

/** The failed packages that `name` depends on, directly or through any chain of siblings. */
function failedDependencies(
  name: string,
  dependenciesOf: (name: string) => string[],
  failed: ReadonlySet<string>
): string[] {
  const reached = new Set(dependenciesOf(name));
  // A Set can grow while it is iterated, so this walks the whole chain.
  for (const dependency of reached) {
    for (const next of dependenciesOf(dependency)) reached.add(next);
  }
  return [...reached].filter((dependency) => failed.has(dependency)).sort();
}

async function published(name: string, version: string): Promise<boolean> {
  const result = await $`npm view ${`${name}@${version}`} version --json`.quiet().nothrow();
  if (result.exitCode === 0) return result.stdout.toString().trim() !== '';
  if (/E404|404 Not Found/.test(result.stderr.toString())) return false;
  throw new Error(`could not query the registry for ${name}: ${result.stderr.toString().slice(0, 300)}`);
}

const pending: string[] = [];
for (const name of order) {
  const manifest = manifests.get(name)!;
  if (manifest.private) continue;
  // A public package must not depend on a private one.
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    if (manifests.get(dependency)?.private) throw new Error(`${name} depends on private ${dependency}`);
  }
  if (await published(name, manifest.version)) continue;
  pending.push(name);
}

console.log(pending.length === 0 ? 'Nothing to publish.' : `To publish:\n${pending.map((name) => `  ${name}@${manifests.get(name)!.version}`).join('\n')}`);
if (mode === 'plan' || pending.length === 0) process.exit(0);

await rm(`${root}artifacts`, { recursive: true, force: true });
await $`bun scripts/pack.ts`.cwd(root).quiet();
const done: string[] = [];
const failed = new Set<string>();
const skipped: string[] = [];
const dependenciesOf = (name: string): string[] => Object.keys(manifests.get(name)?.dependencies ?? {});
const label = (name: string): string => `${name}@${manifests.get(name)!.version}`;
for (const name of pending) {
  // `pending` has dependencies first, so every failure that matters is already known.
  const because = failedDependencies(name, dependenciesOf, failed);
  if (because.length > 0) {
    const reason = `${label(name)} (depends on failed ${because.map(label).join(', ')})`;
    console.log(`skipped ${reason}`);
    skipped.push(reason);
    continue;
  }
  const { version } = manifests.get(name)!;
  const tarball = `${root}artifacts/${name.slice(1).replace('/', '-')}-${version}.tgz`;
  const flags = ['--access', 'public', ...(mode === 'dry-run' ? ['--dry-run'] : [])];
  // npm limits how fast one account creates packages (HTTP 429); wait and retry.
  for (let attempt = 1; ; attempt += 1) {
    const result = await $`npm publish ${tarball} ${flags}`.cwd(root).nothrow();
    if (result.exitCode === 0) break;
    // The registry can answer "not found" for a minute after a version appears.
    if (/cannot publish over the previously published versions/.test(result.stderr.toString())) {
      console.log(`${name}@${version} is already on npm`);
      break;
    }
    const rateLimited = /E429|429 Too Many Requests/.test(result.stderr.toString());
    if (!rateLimited || attempt === 4) {
      failed.add(name);
      break;
    }
    const waitMs = 120_000 * attempt;
    console.log(`npm is rate limiting new packages; retrying ${name} in ${waitMs / 60_000} min`);
    await Bun.sleep(waitMs);
  }
  if (failed.has(name)) {
    console.error(`npm publish failed for ${name}@${version}`);
    continue;
  }
  console.log(`${mode === 'dry-run' ? 'checked' : 'published'} ${name}@${version}`);
  done.push(label(name));
}

const section = (title: string, lines: string[]): string =>
  `${title} (${lines.length}):${lines.map((line) => `\n  ${line}`).join('')}`;
console.log(
  [
    '\nSummary',
    section(mode === 'dry-run' ? 'checked' : 'published', done),
    section('failed', [...failed].map(label)),
    section('skipped', skipped)
  ].join('\n')
);
if (failed.size > 0) process.exit(1);
