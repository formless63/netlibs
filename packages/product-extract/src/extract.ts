import type { AdapterContext, PlatformAdapter, ProductCandidate } from './candidate.ts';
import { createContext, Diagnostics } from './context.ts';
import { currencyCode } from './decimal.ts';
import { exceedsDepth, PageView, type Page } from './dom.ts';
import { ProductExtractError } from './errors.ts';
import { hasListing, readJsonLd, schemaCandidates } from './jsonld.ts';
import { resolveLimits, type Limits } from './limits.ts';
import { buildProducts } from './merge.ts';
import { readMicrodata } from './microdata.ts';
import { openGraphCandidate } from './opengraph.ts';
import { defaultRegistry, type PlatformRegistry } from './registry.ts';
import { selectorCandidate, type SelectorRules } from './selectors.ts';
import type { PageExtraction, PageType, PlatformMatch, Product } from './types.ts';
import { resolveUrl, sameSite } from './url.ts';

export interface PageInput {
  /** The page's URL: the base for relative links. http or https. */
  url: string;
  /** The page's HTML, already decoded to a string. */
  html: string;
}

export interface ExtractOptions {
  /** Adapters to use. Default: the built-in ones. */
  registry?: PlatformRegistry | undefined;
  /** Use this adapter instead of detecting one (its id), or `false` for none. */
  platform?: string | false | undefined;
  /** CSS selectors for pages without structured data. They fill gaps and never override structured values. */
  selectors?: SelectorRules | undefined;
  /** ISO 4217 code assumed where the page states an amount without a currency. Default: none (currency stays null). */
  currency?: string | undefined;
  /** How to read "1,234" or "1.234" in display text when nothing else decides. Default: as thousands. */
  decimalSeparator?: '.' | ',' | undefined;
  /** Passed through to the result; this package never reads a clock. */
  observedAt?: string | undefined;
  limits?: Partial<Limits> | undefined;
}

/** Minimum detection confidence for an adapter to be used. */
const DETECT_THRESHOLD = 0.4;

function pageUrlOf(url: string): string {
  if (typeof url !== 'string') throw new ProductExtractError('invalid_input', 'url must be a string');
  const r = resolveUrl(url, null);
  if (!r.ok) throw new ProductExtractError('invalid_input', 'url must be an absolute http or https URL without credentials');
  return r.url;
}

export function detectPlatformOn(page: Page, registry: PlatformRegistry, diagnostics: Diagnostics | null): { adapter: PlatformAdapter; match: PlatformMatch } | null {
  let best: { adapter: PlatformAdapter; match: PlatformMatch } | null = null;
  for (const adapter of registry.adapters) {
    let signal;
    try {
      signal = adapter.detect(page);
    } catch {
      diagnostics?.add('adapter_failed', `adapter "${adapter.id}" failed in detect`, null);
      continue;
    }
    if (!signal || !(signal.confidence >= DETECT_THRESHOLD)) continue;
    const confidence = Math.min(1, Math.max(0, signal.confidence));
    if (!best || confidence > best.match.confidence) {
      best = { adapter, match: { id: adapter.id, confidence, evidence: (signal.evidence ?? []).slice(0, 10).map(String) } };
    }
  }
  return best;
}

const GENERIC_RULES: [RegExp, PageType][] = [
  [/^\/$/, 'home'],
  [/^\/(cart|basket|bag)(\/|$)/, 'cart'],
  [/^\/checkouts?(\/|$)/, 'checkout'],
  [/^\/(account|my-account|login|signin|sign-in|register|customer)(\/|$)/, 'account'],
  [/^\/search(\/|$)/, 'search'],
  [/^\/(blogs?|news|articles?|posts?)(\/|$)/, 'article'],
  [/^\/(products?|p|item|items|dp)\/[^/]+/, 'product'],
  [/^\/(collections?|categor(y|ies)|shop|catalog|c|department)(\/|$)/, 'category'],
];

function genericUrlType(url: URL): PageType {
  const path = url.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  if (url.searchParams.has('q') && path.includes('search')) return 'search';
  for (const [re, type] of GENERIC_RULES) if (re.test(path)) return type;
  return 'unknown';
}

/**
 * Page type from the URL alone, without fetching anything. Uses the named adapter's URL rules
 * when given, then generic path patterns.
 */
export function classifyUrl(url: string, platform?: string, registry: PlatformRegistry = defaultRegistry): PageType {
  let parsed: URL;
  try {
    parsed = new URL(pageUrlOf(url));
  } catch {
    return 'unknown';
  }
  const adapter = platform ? registry.get(platform) : undefined;
  return adapter?.classifyUrl?.(parsed) ?? genericUrlType(parsed);
}

function classifyPage(page: Page, adapter: PlatformAdapter | null, products: Product[], listing: boolean, pageUrls: Set<string>): PageType {
  if (adapter?.classifyPage) {
    try {
      const t = adapter.classifyPage(page);
      if (t) return t;
    } catch {
      // fall through to generic rules
    }
  }
  const url = new URL(page.url);
  const byUrl = adapter?.classifyUrl?.(url) ?? genericUrlType(url);
  const ogProduct = (page.meta('og:type')[0] ?? '').toLowerCase().includes('product');
  if (products.length === 1 && !listing) return 'product';
  if (products.length > 1) {
    if (products.some((p) => p.url !== null && pageUrls.has(p.url)) && !listing) return 'product';
    return byUrl === 'product' ? 'product' : 'category';
  }
  if (products.length === 1 && listing) return byUrl === 'product' || ogProduct ? 'product' : 'category';
  return byUrl;
}

/**
 * The parsed page, or null when its elements nest deeper than `maxDomDepth`: such a page is
 * refused before any tree is built, since tree building and selector matching grow with depth.
 */
function openPage(url: string, html: string, limits: Limits, textCap: number): PageView | null {
  if (exceedsDepth(html, limits.maxDomDepth)) return null;
  return new PageView(url, html, { textCap, rawCap: limits.maxJsonLength });
}

function canonicalOf(page: Page, ctx: AdapterContext): string | null {
  const href = page.first('link[rel~="canonical"][href]')?.attr('href') ?? page.meta('og:url')[0] ?? null;
  if (!href) return null;
  const url = ctx.resolveUrl(href, 'link[rel=canonical]');
  if (!url) return null;
  if (!sameSite(url, page.url)) {
    ctx.diagnostic('cross_host_url', 'canonical URL points at another site, port or a downgraded scheme; ignored', 'link[rel=canonical]');
    return null;
  }
  return url;
}

/**
 * Extracts every product a page describes. Reads JSON-LD, microdata and Open Graph on every
 * page, then the detected platform adapter, then the caller's selectors. Never fetches, never
 * runs page scripts. Throws `ProductExtractError` only for an unusable URL or oversized HTML.
 */
export function extractProducts(input: PageInput, options: ExtractOptions = {}): PageExtraction {
  const limits = resolveLimits(options.limits);
  const url = pageUrlOf(input?.url);
  if (typeof input.html !== 'string') throw new ProductExtractError('invalid_input', 'html must be a string');
  if (input.html.length > limits.maxHtmlLength) throw new ProductExtractError('too_large', `html is longer than ${limits.maxHtmlLength} characters`);
  const fallbackCurrency = options.currency === undefined ? null : currencyCode(options.currency);
  if (options.currency !== undefined && fallbackCurrency === null) throw new ProductExtractError('invalid_input', 'currency must be a three-letter ISO 4217 code');
  const registry = options.registry ?? defaultRegistry;
  const diagnostics = new Diagnostics(limits.maxDiagnostics);
  const ctx = createContext({ baseUrl: url, limits, diagnostics, decimalSeparator: options.decimalSeparator, currency: fallbackCurrency });
  const forced = typeof options.platform === 'string' ? (registry.get(options.platform) ?? null) : null;
  if (typeof options.platform === 'string' && !forced) throw new ProductExtractError('invalid_input', `no adapter with id "${options.platform}"`);
  const page = openPage(url, input.html, limits, Math.max(limits.maxTextLength, limits.maxDescriptionLength));
  if (!page) {
    diagnostics.add('limit_reached', `elements nest deeper than ${limits.maxDomDepth}; page not read`, null);
    return { url, canonicalUrl: null, observedAt: options.observedAt ?? null, platform: null, pageType: 'unknown', products: [], diagnostics: diagnostics.finish() };
  }

  let adapter: PlatformAdapter | null = null;
  let platform: PlatformMatch | null = null;
  if (forced) {
    adapter = forced;
    platform = { id: adapter.id, confidence: 1, evidence: ['chosen by the caller'] };
  } else if (options.platform !== false) {
    const found = detectPlatformOn(page, registry, diagnostics);
    adapter = found?.adapter ?? null;
    platform = found?.match ?? null;
  }

  // Every reader is isolated: a failure in one (a bug, or input that exhausts the stack) becomes a
  // diagnostic and the others still run.
  const guard = <T>(what: string, fallback: T, run: () => T): T => {
    try {
      return run();
    } catch (error) {
      diagnostics.add('adapter_failed', `${what} failed${error instanceof RangeError ? ' (input too deeply nested)' : ''}`, null);
      return fallback;
    }
  };
  const isCandidate = (c: unknown): c is ProductCandidate =>
    c !== null && typeof c === 'object' && typeof (c as ProductCandidate).method === 'string';
  const jsonLd = guard('JSON-LD reader', [], () => readJsonLd(page, ctx));
  const microdata = guard('microdata reader', [], () => readMicrodata(page, limits.maxJsonNodes, limits.maxProducts * 2));
  const candidates: ProductCandidate[] = [
    ...guard('JSON-LD products', [], () => schemaCandidates(jsonLd, ctx, 'json-ld')),
    ...guard('microdata products', [], () => schemaCandidates(microdata, ctx, 'microdata')),
  ];
  const og = guard('Open Graph reader', null, () => openGraphCandidate(page, ctx));
  if (og) candidates.push(og);
  if (adapter?.extract) {
    const found = guard(`adapter "${adapter.id}" extract`, null, () => adapter.extract!(page, ctx));
    if (Array.isArray(found)) candidates.push(...found.filter(isCandidate));
  }
  if (options.selectors) {
    const selectors = options.selectors;
    const c = guard('selector rules', null, () => selectorCandidate(page, selectors, ctx));
    if (c) candidates.push(c);
  }

  const canonicalUrl = guard('canonical URL', null, () => canonicalOf(page, ctx));
  const pageUrls = new Set([url, ...(canonicalUrl ? [canonicalUrl] : [])]);
  const products = guard('merge', [] as Product[], () => buildProducts(candidates, {
    limits,
    diagnostics,
    baseUrl: url,
    currency: fallbackCurrency,
    adapter: adapter?.id ?? null,
    pageUrls: [...pageUrls],
  }));
  return {
    url,
    canonicalUrl,
    observedAt: options.observedAt ?? null,
    platform,
    pageType: guard('page classification', 'unknown' as PageType, () => classifyPage(page, adapter, products, hasListing(jsonLd), pageUrls)),
    products,
    diagnostics: diagnostics.finish(),
  };
}

/** Detects the storefront platform of a page without extracting products. */
export function detectPlatform(input: PageInput, options: { registry?: PlatformRegistry | undefined; limits?: Partial<Limits> | undefined } = {}): PlatformMatch | null {
  const limits = resolveLimits(options.limits);
  const url = pageUrlOf(input?.url);
  if (typeof input.html !== 'string') throw new ProductExtractError('invalid_input', 'html must be a string');
  if (input.html.length > limits.maxHtmlLength) throw new ProductExtractError('too_large', `html is longer than ${limits.maxHtmlLength} characters`);
  const page = openPage(url, input.html, limits, limits.maxTextLength);
  return page ? (detectPlatformOn(page, options.registry ?? defaultRegistry, null)?.match ?? null) : null;
}
