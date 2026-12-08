import { ProductExtractError } from './errors.ts';

/** Bounds on input and output. Every value can be lowered (or raised) per call. */
export interface Limits {
  /** Longest HTML accepted, in UTF-16 code units. Longer input is refused. Default 5,000,000. */
  maxHtmlLength: number;
  /**
   * Deepest element nesting kept. Start tags nested deeper are removed before parsing (their text
   * stays) and a diagnostic says how many. Default 512.
   */
  maxDomDepth: number;
  /** Longest single JSON text (a JSON-LD block, an embedded blob, a catalog payload). Default 2,000,000. */
  maxJsonLength: number;
  /** Deepest JSON nesting read. Default 64. */
  maxJsonDepth: number;
  /** Most JSON values read from one JSON text. Default 200,000. */
  maxJsonNodes: number;
  /** Most JSON-LD blocks read from one page. Default 64. */
  maxJsonLdBlocks: number;
  /** Most products returned. Default 100. */
  maxProducts: number;
  /** Most variants per product. Default 250. */
  maxVariants: number;
  /** Most offers per product or variant. Default 50. */
  maxOffers: number;
  /** Most images per product or variant. Default 50. */
  maxImages: number;
  /** Most attributes per product or variant. Default 100. */
  maxAttributes: number;
  /** Most source facts kept per product. Default 400. */
  maxFacts: number;
  /** Most diagnostics returned. Default 100. */
  maxDiagnostics: number;
  /** Longest title, name or short text kept, in characters. Default 1,000. */
  maxTextLength: number;
  /** Longest description kept, in characters. Default 20,000. */
  maxDescriptionLength: number;
}

export const defaultLimits: Readonly<Limits> = Object.freeze({
  maxHtmlLength: 5_000_000,
  maxDomDepth: 512,
  maxJsonLength: 2_000_000,
  maxJsonDepth: 64,
  maxJsonNodes: 200_000,
  maxJsonLdBlocks: 64,
  maxProducts: 100,
  maxVariants: 250,
  maxOffers: 50,
  maxImages: 50,
  maxAttributes: 100,
  maxFacts: 400,
  maxDiagnostics: 100,
  maxTextLength: 1_000,
  maxDescriptionLength: 20_000,
});

export function resolveLimits(given: Partial<Limits> | undefined): Limits {
  const out: Limits = { ...defaultLimits };
  if (!given) return out;
  for (const key of Object.keys(defaultLimits) as (keyof Limits)[]) {
    const v = given[key];
    if (v === undefined) continue;
    if (!Number.isSafeInteger(v) || v < 1) {
      throw new ProductExtractError('invalid_input', `limits.${key} must be a positive integer`);
    }
    out[key] = v;
  }
  return out;
}
