import type { PlatformAdapter } from './candidate.ts';
import { ProductExtractError } from './errors.ts';
import { bigCommerceAdapter } from './platforms/bigcommerce.ts';
import { squarespaceAdapter, wixAdapter } from './platforms/hosted.ts';
import { openCartAdapter } from './platforms/opencart.ts';
import { shopifyAdapter } from './platforms/shopify.ts';
import { wooCommerceAdapter } from './platforms/woocommerce.ts';

/** The built-in adapters, in detection order. */
export const defaultPlatformAdapters: readonly PlatformAdapter[] = Object.freeze([
  shopifyAdapter,
  wooCommerceAdapter,
  bigCommerceAdapter,
  openCartAdapter,
  wixAdapter,
  squarespaceAdapter,
]);

export interface PlatformRegistry {
  readonly adapters: readonly PlatformAdapter[];
  get(id: string): PlatformAdapter | undefined;
}

export interface RegistryOptions {
  /** Include the built-in adapters after the given ones. Default true. */
  includeDefaults?: boolean | undefined;
}

/**
 * A set of adapters. Adapters given here come first, and one with the id of a built-in
 * adapter replaces it. Ids are lower-case letters, digits and dashes.
 */
export function createPlatformRegistry(adapters: readonly PlatformAdapter[] = [], options: RegistryOptions = {}): PlatformRegistry {
  const list: PlatformAdapter[] = [];
  const ids = new Set<string>();
  for (const a of adapters) {
    if (!a || typeof a.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(a.id) || typeof a.detect !== 'function') {
      throw new ProductExtractError('invalid_input', 'an adapter needs an id of lower-case letters, digits and dashes, and a detect function');
    }
    if (ids.has(a.id)) throw new ProductExtractError('invalid_input', `adapter id "${a.id}" is registered twice`);
    ids.add(a.id);
    list.push(a);
  }
  if (options.includeDefaults !== false) for (const a of defaultPlatformAdapters) if (!ids.has(a.id)) list.push(a);
  const frozen = Object.freeze(list);
  return { adapters: frozen, get: (id) => frozen.find((a) => a.id === id) };
}

export const defaultRegistry: PlatformRegistry = createPlatformRegistry();
