/**
 * URL handling for untrusted page data: http(s) only, no credentials, bounded length.
 *
 * Hosts are not filtered: a URL naming `localhost`, `127.0.0.1`, `[::1]` or a private range is
 * returned as written, since it is only data here. A caller that fetches URLs taken from
 * extraction results must check the host first (for example with `isPrivateHost` from
 * `@formless63/provider-http`).
 */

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
 * Whether `candidate` may stand for `page` as its canonical address: the same host (ignoring one
 * leading `www.`), the same port, and the same scheme or an upgrade from http to https. A
 * downgrade to http or a different port is refused. Deliberately strict: a page cannot claim
 * another site's URL as its canonical address.
 */
export function sameSite(candidate: string, page: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(candidate);
    b = new URL(page);
  } catch {
    return false;
  }
  const strip = (h: string): string => h.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (strip(a.hostname) !== strip(b.hostname)) return false;
  const port = (u: URL): string => u.port || (u.protocol === 'https:' ? '443' : u.protocol === 'http:' ? '80' : '');
  if (a.protocol === b.protocol) return port(a) === port(b);
  // http page, https canonical on default ports: an upgrade.
  return a.protocol === 'https:' && b.protocol === 'http:' && a.port === '' && b.port === '';
}
