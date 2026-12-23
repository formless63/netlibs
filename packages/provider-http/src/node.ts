import { lookup } from 'node:dns/promises';

import type { ResolveHost } from './host-guard.ts';

/**
 * All addresses of a host name from the system resolver: the one `fetch`
 * uses in Node, so hosts-file entries are seen too.
 */
export const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true })).map(({ address }) => address);
