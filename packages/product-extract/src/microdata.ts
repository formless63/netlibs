/** HTML microdata (`itemscope` / `itemprop`) → schema.org-shaped objects for `schemaCandidates`. */
import type { ItemScope, PageElement, PageView } from './dom.ts';
import type { JsonObject, JsonValue } from './json.ts';

const URL_PROPS: Record<string, string> = { a: 'href', area: 'href', link: 'href', img: 'src', audio: 'src', video: 'src', source: 'src', iframe: 'src', embed: 'src', track: 'src', object: 'data' };

const MAX_VALUES = 100;

function propValue(el: PageElement): string {
  const content = el.attr('content');
  if (content !== null) return content;
  const urlAttr = URL_PROPS[el.tag];
  if (urlAttr) return el.attr(urlAttr) ?? '';
  if (el.tag === 'data' || el.tag === 'meter') return el.attr('value') ?? '';
  if (el.tag === 'time') return el.attr('datetime') ?? el.text();
  return el.text();
}

function toObject(scopes: ItemScope[], index: number, depth: number): JsonObject {
  const scope = scopes[index]!;
  const obj = Object.create(null) as JsonObject;
  const type = scope.element.attr('itemtype');
  if (type) obj['@type'] = type.trim().split(/\s+/);
  const id = scope.element.attr('itemid');
  if (id) obj['@id'] = id;
  if (depth > 8) return obj;
  const values = new Map<string, JsonValue[]>();
  for (const prop of scope.props) {
    // A name repeated thousands of times is noise; keep the first values only.
    const names = prop.names.filter((name) => (values.get(name)?.length ?? 0) < MAX_VALUES);
    if (names.length === 0) continue;
    const value: JsonValue = prop.scope !== null ? toObject(scopes, prop.scope, depth + 1) : propValue(prop.element).trim();
    for (const name of names) {
      const list = values.get(name);
      if (list) list.push(value);
      else values.set(name, [value]);
    }
  }
  for (const [name, list] of values) obj[name] = list.length === 1 ? list[0]! : list;
  return obj;
}

/** Top-level microdata items (scopes that are not themselves a property of another item). */
export function readMicrodata(page: PageView, maxProps: number, maxItems: number): { value: JsonValue; locator: string }[] {
  const scopes = page.itemScopes(maxItems * 4, maxProps);
  const out: { value: JsonValue; locator: string }[] = [];
  for (let i = 0; i < scopes.length && out.length < maxItems; i++) {
    if (!scopes[i]!.isProperty) out.push({ value: toObject(scopes, i, 0), locator: `microdata[${out.length}]` });
  }
  return out;
}
