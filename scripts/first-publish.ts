/**
 * The maintainer's first publish of one or more new packages, run by hand:
 *
 *   bun run first-publish <name> [<name>...]     (name = folder under packages/)
 *
 * npm lets a trusted publisher be set only on a package that already exists,
 * so each new package is published once here, then trusted, then locked to
 * publishing with two-factor authentication. Packages already on npm are
 * skipped. npm runs interactively (browser or one-time-code approval); this
 * script never reads, prints or stores a token and never writes an .npmrc.
 * See docs/releasing.md, "A new package".
 */
import { copyFile, mkdir, rm } from 'node:fs/promises';

const root = new URL('..', import.meta.url).pathname;
const outDir = `${root}artifacts/first-publish`;
const npm = ['npx', '-y', 'npm@12'];

type Manifest = { name: string; version: string; private?: boolean; dependencies?: Record<string, string> };
type Row = { name: string; published: boolean; trusted: boolean; mfa: boolean; failed: string | null };

const names = [...new Set(process.argv.slice(2))];
if (names.length === 0) {
  console.error('usage: bun run first-publish <name> [<name>...]   (name = folder under packages/)');
  process.exit(2);
}

// 1. Validate every name before doing anything.
const manifests = new Map<string, Manifest>();
const problems: string[] = [];
for (const name of names) {
  const file = Bun.file(`${root}packages/${name}/package.json`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || !(await file.exists())) {
    problems.push(`${name}: no such package under packages/`);
    continue;
  }
  const manifest = (await file.json()) as Manifest;
  if (manifest.private) problems.push(`${name}: package is private`);
  else manifests.set(name, manifest);
}
if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}

/** True when the package (any version) is on the registry. */
async function onNpm(packageName: string): Promise<boolean> {
  const response = await fetch(`https://registry.npmjs.org/${packageName.replace('/', '%2F')}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return false;
  if (response.ok) return true;
  throw new Error(`could not query the registry for ${packageName}: HTTP ${response.status}`);
}

const pending: string[] = [];
for (const name of names) {
  const packageName = manifests.get(name)!.name;
  if (await onNpm(packageName)) console.log(`skip ${packageName}: already on npm (this script only does first publishes)`);
  else pending.push(name);
}
if (pending.length === 0) {
  console.log('Nothing to publish.');
  process.exit(0);
}

/** Dependencies before dependents, among the packages being published. */
const order: string[] = [];
const visit = (name: string, path: string[] = []): void => {
  if (order.includes(name)) return;
  if (path.includes(name)) throw new Error(`dependency cycle: ${[...path, name].join(' -> ')}`);
  for (const dependency of Object.keys(manifests.get(name)!.dependencies ?? {})) {
    const sibling = pending.find((other) => manifests.get(other)!.name === dependency);
    if (sibling) visit(sibling, [...path, name]);
  }
  order.push(name);
};
for (const name of pending) visit(name);

console.log(`First publish of:\n${order.map((name) => `  ${manifests.get(name)!.name}@${manifests.get(name)!.version}`).join('\n')}\n`);

/** Runs a command with the terminal attached, so npm can prompt. */
async function run(command: string[], cwd = root): Promise<boolean> {
  console.log(`\n$ ${command.join(' ')}`);
  const child = Bun.spawn(command, { cwd, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  return (await child.exited) === 0;
}

let interrupted = false;
process.on('SIGINT', () => {
  // The child gets the same Ctrl-C; stop starting new steps and let `finally` log out.
  interrupted = true;
});

const rows: Row[] = order.map((name) => ({ name, published: false, trusted: false, mfa: false, failed: null }));
const tarballs = new Map<string, string>();
let loginStarted = false;
try {
  // 2. Install and build once.
  if (!(await run(['bun', 'install', '--frozen-lockfile'])) || !(await run(['bun', 'run', 'build']))) {
    throw new Error('install or build failed');
  }

  // 3. Pack each package, with the licence files npm needs copied in for the pack only.
  await mkdir(outDir, { recursive: true });
  for (const row of rows) {
    const dir = `${root}packages/${row.name}`;
    const { name: packageName, version } = manifests.get(row.name)!;
    const copied = [`${dir}/LICENSE`];
    try {
      await copyFile(`${root}LICENSE`, `${dir}/LICENSE`);
      if (/^(editor-|viewer)/.test(row.name)) {
        await copyFile(`${root}THIRD_PARTY_NOTICES.md`, `${dir}/THIRD_PARTY_NOTICES.md`);
        copied.push(`${dir}/THIRD_PARTY_NOTICES.md`);
      }
      if (!(await run(['bun', 'pm', 'pack', '--destination', outDir], dir))) throw new Error('bun pm pack failed');
      const tarball = `${outDir}/${packageName.slice(1).replace('/', '-')}-${version}.tgz`;
      if (!(await Bun.file(tarball).exists())) throw new Error(`expected tarball not found: ${tarball}`);
      tarballs.set(row.name, tarball);
    } catch (error) {
      row.failed = 'pack';
      console.error(`pack failed for ${packageName}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      for (const file of copied) await rm(file, { force: true });
    }
  }

  // 4. Log in once, then publish, trust and lock each package in turn.
  if (rows.some((row) => !row.failed) && !interrupted) {
    loginStarted = true;
    if (!(await run([...npm, 'login']))) throw new Error('npm login failed');
  }
  for (const row of rows) {
    if (row.failed || interrupted) continue;
    const packageName = manifests.get(row.name)!.name;
    const steps: [keyof Pick<Row, 'published' | 'trusted' | 'mfa'>, string, string[]][] = [
      ['published', 'publish', [...npm, 'publish', tarballs.get(row.name)!, '--access', 'public']],
      ['trusted', 'trust', [...npm, 'trust', 'github', packageName, '--file', 'release.yml', '--repo', 'formless63/netlibs', '--allow-publish']],
      // Only after trust, or the next release fails with 403.
      ['mfa', 'access', [...npm, 'access', 'set', 'mfa=publish', packageName]],
    ];
    for (const [field, label, command] of steps) {
      if (interrupted || !(await run(command))) {
        row.failed = label;
        break;
      }
      row[field] = true;
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  for (const row of rows) row.failed ??= 'not started';
} finally {
  // 5. Always log out, even after a failure or Ctrl-C.
  if (loginStarted) await run([...npm, 'logout']);
}

// 6. Summary.
const mark = (done: boolean): string => (done ? 'yes' : 'no');
console.log(`\n${'package'.padEnd(28)}${'published'.padEnd(11)}${'trusted'.padEnd(9)}${'mfa'.padEnd(6)}failed step`);
for (const row of rows) {
  console.log(`${row.name.padEnd(28)}${mark(row.published).padEnd(11)}${mark(row.trusted).padEnd(9)}${mark(row.mfa).padEnd(6)}${row.failed ?? '-'}`);
}
const failed = interrupted || rows.some((row) => row.failed);
console.log(
  failed
    ? '\nSome steps failed or were interrupted. A package that was published is skipped on a rerun: finish its\nremaining steps with the manual commands in docs/releasing.md.'
    : '\nDone. Rerun the failed Release run on GitHub; it should report nothing to publish.',
);
process.exit(failed ? 1 : 0);
