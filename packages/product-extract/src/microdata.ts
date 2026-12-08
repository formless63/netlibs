/** HTML microdata (`itemscope` / `itemprop`) → schema.org-shaped objects for `schemaCandidates`. */
import { sameElement, type Page, type PageElement } from './dom.ts';
import type { JsonObject, JsonValue } from './json.ts';

const URL_PROPS: Record<string, string> = { a: 'href', area: 'href', link: 'href', img: 'src', audio: 'src', video: 'src', source: 'src', iframe: 'src', embed: 'src', track: 'src', object: 'data' };

function propValue(el: PageElement): string {
  const content = el.attr('content');
  if (content !== null) return content;
  const urlAttr = URL_PROPS[el.tag];
  if (urlAttr) return el.attr(urlAttr) ?? '';
  if (el.tag === 'data' || el.tag === 'meter') return el.attr('value') ?? '';
  if (el.tag === 'time') return el.attr('datetime') ?? el.text();
  return el.text();
}

function toObject(scope: PageElement, depth: number, budget: { left: number }): JsonObject {
  const obj = Object.create(null) as JsonObject;
  const type = scope.attr('itemtype');
  if (type) obj['@type'] = type.trim().split(/\s+/);
  const id = scope.attr('itemid');
  if (id) obj['@id'] = id;
  if (depth > 8) return obj;
  for (const el of scope.all('[itemprop]')) {
    if (budget.left-- <= 0) break;
    // Only properties whose nearest enclosing scope is this one.
    const owner = el.parent()?.closest('[itemscope]') ?? null;
    if (!sameElement(owner, scope)) continue;
    const value: JsonValue = el.attr('itemscope') !== null ? toObject(el, depth + 1, budget) : propValue(el).trim();
    for (const name of (el.attr('itemprop') ?? '').trim().split(/\s+/)) {
      if (!name) continue;
      const prior = obj[name];
      obj[name] = prior === undefined ? value : Array.isArray(prior) ? [...prior, value] : [prior, value];
    }
  }
  return obj;
}

/** Top-level microdata items (scopes that are not themselves a property of another item). */
export function readMicrodata(page: Page, maxNodes: number, maxItems: number): { value: JsonValue; locator: string }[] {
  const budget = { left: maxNodes };
  return page
    .all('[itemscope]')
    .filter((el) => el.attr('itemprop') === null)
    .slice(0, maxItems)
    .map((el, i) => ({ value: toObject(el, 0, budget), locator: `microdata[${i}]` }));
}
