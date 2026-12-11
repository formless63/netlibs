import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createEbayClient, EBAY_SCOPE_SELL_LISTING, parseEbayUserToken, type EbayListingCreateInput } from '../src/index.ts';

type Mode = 'validate' | 'create' | 'observe' | 'end';
export function qualificationMode(env: NodeJS.ProcessEnv, command?: string): Mode | 'skipped' {
  if (env.EBAY_LISTING_SANDBOX !== '1') return 'skipped';
  if (command !== 'validate' && command !== 'observe' && command !== 'create' && command !== 'end') throw Error();
  if ((command === 'create' || command === 'end') && env.EBAY_LISTING_SANDBOX_WRITE !== '1') throw Error();
  return command;
}

// A claim survives a lost response or process restart. Its directory entry must reach disk too.
export function claim(path: string, value: string) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, value);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const dir = openSync(dirname(path), 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

export async function qualify(env: NodeJS.ProcessEnv, command?: string): Promise<string> {
  const mode = qualificationMode(env, command);
  if (mode === 'skipped') return 'skipped';
  const path = resolve(env.EBAY_LISTING_SANDBOX_FILE || '');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let config;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || stat.size > 131072) throw Error();
    config = JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
  if (config.environment !== 'sandbox' || config.reservedTestSeller !== true) throw Error();
  const draft: EbayListingCreateInput = config.draft;
  if (!/^QUAL-[A-Za-z0-9_-]{1,44}$/.test(draft.sku) || !/^[a-f0-9]{32}$/.test(draft.idempotencyKey)) throw Error();
  const token = parseEbayUserToken(config.token);
  if (!token.scopes.includes(EBAY_SCOPE_SELL_LISTING) || Date.parse(token.accessTokenExpiresAt) < Date.now() + 300000) throw Error();
  const listings = createEbayClient({
    environment: 'sandbox', marketplaceId: 'EBAY_US', clientId: config.clientId, clientSecret: config.clientSecret,
    fetch: async (url, init) => {
      if (String(url) !== 'https://graphqlapi.sandbox.ebay.com/graphql') throw Error();
      return fetch(url, { ...init, redirect: 'error' });
    }
  }).forUser({token}).listings;
  const base = resolve(dirname(path), 'qualification-' + draft.idempotencyKey);
  const fingerprint = createHash('sha256').update(JSON.stringify([config.clientId, draft])).digest('hex');
  if (existsSync(base) && readFileSync(base, 'utf8') !== fingerprint) throw Error();
  const matches = new Map<string, string>();
  for (const state of ['active', 'scheduled', 'ended'] as const) {
    let page: {cursor: string; index: number} | undefined;
    do {
      const result = await listings.searchSku(draft.sku, state, page);
      for (const found of result.listings) {
        if (matches.has(found.id)) throw Error();
        matches.set(found.id, state);
      }
      page = result.nextPage ?? undefined;
    } while (page);
  }
  if (mode === 'validate' || mode === 'create') {
    if (matches.size || existsSync(base)) throw Error();
    if ((await listings.validateCreate(draft)).outcome !== 'validated') throw Error();
    if (mode === 'validate') return 'validated';
    claim(base, fingerprint);
    const created = await listings.create(draft);
    if (created.outcome !== 'executed' || !created.listingId) throw Error();
    claim(base + '.id', created.listingId);
    return 'created';
  }
  if (!existsSync(base)) throw Error();
  if (matches.size !== 1) return 'inconclusive';
  const [id, state] = [...matches.entries()][0]!;
  const detail = await listings.get(id);
  if (detail.items.length !== 1 || detail.items[0]?.sku !== draft.sku) throw Error();
  if (!existsSync(base + '.id')) return 'candidate requires manual reconciliation';
  if (id !== readFileSync(base + '.id', 'utf8')) throw Error();
  if (mode === 'observe' || state === 'ended') return state;
  claim(base + '.end', id);
  if ((await listings.end({listingId: id, reason: 'NOT_AVAILABLE'})).outcome !== 'executed') throw Error();
  return 'end acknowledged; observe again';
}

if (import.meta.main) {
  try { console.log(await qualify(process.env, process.argv[2])); }
  catch { console.error('Qualification stopped. Check local setup or reconcile the reserved SKU before any further write.'); process.exitCode = 1; }
}
