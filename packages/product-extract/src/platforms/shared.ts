import type { Page } from '../dom.ts';
import { hostMatches } from '../url.ts';

/** Hosts of external scripts, stylesheets and images, for platform fingerprints. */
export function assetHosts(page: Page): Set<string> {
  const hosts = new Set<string>();
  for (const el of page.all('script[src], link[href], img[src]')) {
    if (hosts.size > 200) break;
    const raw = el.attr('src') ?? el.attr('href');
    if (!raw) continue;
    try {
      hosts.add(new URL(raw, page.url).hostname.toLowerCase());
    } catch {
      // ignore
    }
  }
  return hosts;
}

/** True when any asset host is `domain` or one of its subdomains (label boundary, never a suffix match). */
export const anyHost = (hosts: Set<string>, domain: string): boolean => [...hosts].some((h) => hostMatches(h, domain));

/** Inline script text containing `needle` (first match), or null. Bounded to the first 200 scripts. */
export function scriptContaining(page: Page, needle: string | RegExp): string | null {
  for (const el of page.scripts().slice(0, 200)) {
    const t = el.rawText();
    if (typeof needle === 'string' ? t.includes(needle) : needle.test(t)) return t;
  }
  return null;
}

/** Text of each breadcrumb link, without a leading "Home". */
export function breadcrumb(page: Page, selector: string): string[] {
  const parts = page
    .all(selector)
    .map((el) => el.text())
    .filter(Boolean);
  if (parts[0] && /^(home|shop)$/i.test(parts[0])) parts.shift();
  return parts.slice(0, 20);
}

export function score(evidence: [boolean, number, string][]): { confidence: number; evidence: string[] } | null {
  const hit = evidence.filter(([ok]) => ok);
  if (hit.length === 0) return null;
  return { confidence: Math.min(1, hit.reduce((s, [, w]) => s + w, 0)), evidence: hit.map(([, , e]) => e) };
}

export const pathOf = (url: URL): string => url.pathname.toLowerCase().replace(/\/+$/, '') || '/';
