/** URL handling for untrusted page data: http(s) only, no credentials, bounded length. */

const MAX_URL_LENGTH = 4096;
const TRACKING = /^(utm_[a-z0-9_]+|fbclid|gclid|gbraid|wbraid|msclkid|dclid|yclid|mc_cid|mc_eid|_ga|_gl|igshid|srsltid)$/i;

export type UrlProblem = 'invalid_url' | 'unsupported_url_scheme';

export type ResolvedUrl = { ok: true; url: string } | { ok: false; problem: UrlProblem };

/**
 * Resolves `href` against `base` and returns an absolute http(s) URL without its fragment or
 * tracking parameters. Refuses other schemes (`javascript:`, `data:`, `file:` …), embedded
 * credentials, and anything that does not parse.
 */
export function resolveUrl(href: string, base: string | null): ResolvedUrl {
  const trimmed = href.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (trimmed === '' || trimmed.length > MAX_URL_LENGTH) return { ok: false, problem: 'invalid_url' };
  let url: URL;
  try {
    url = base === null ? new URL(trimmed) : new URL(trimmed, base);
  } catch {
    return { ok: false, problem: 'invalid_url' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, problem: 'unsupported_url_scheme' };
  if (url.username || url.password || url.hostname === '') return { ok: false, problem: 'invalid_url' };
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (TRACKING.test(key)) url.searchParams.delete(key);
  const out = url.toString();
  return out.length > MAX_URL_LENGTH ? { ok: false, problem: 'invalid_url' } : { ok: true, url: out };
}

/** Lower-cased host name without a trailing dot, or null. */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}

/**
 * True when `host` is `domain` or a subdomain of it, on a label boundary:
 * `cdn.shopify.com` matches `shopify.com`; `evilshopify.com` and `shopify.com.example` do not.
 */
export function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  const d = domain.toLowerCase().replace(/^\./, '').replace(/\.$/, '');
  if (d === '' || h === '') return false;
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Whether two hosts are the same site for canonical URLs: equal, ignoring one leading `www.`.
 * Deliberately strict: a page cannot claim another site's URL as its canonical address.
 */
export function sameSite(a: string, b: string): boolean {
  const strip = (h: string): string => h.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return strip(a) === strip(b);
}
