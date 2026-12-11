import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claim, qualify } from './sandbox-qualification.ts';

test('skip and write consent guards run before reading any credential setting', async () => {
  const env = { get EBAY_LISTING_SANDBOX_FILE():string { throw Error('credential setting accessed'); } };
  expect(await qualify(env, 'create')).toBe('skipped');
  for (const mode of ['create', 'end']) {
    await expect(qualify(Object.assign(Object.create(env), { EBAY_LISTING_SANDBOX: '1' }), mode)).rejects.toThrow(/^$/);
  }
});

test('a write with a lost reply keeps its exclusive claim across another invocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qualification-'));
  try {
    const file = join(dir, 'claim');
    claim(file, 'first');
    expect(() => claim(file, 'second')).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('first');
  } finally { rmSync(dir, { recursive: true }); }
});
