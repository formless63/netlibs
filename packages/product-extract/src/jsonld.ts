/** Schema.org JSON-LD: every block, `@graph`s, nested products and `@id` references. */
import type { AdapterContext, ProductCandidate } from './candidate.ts';
import type { Page } from './dom.ts';
import { asList, field, isObject, text, type JsonObject, type JsonValue } from './json.ts';
import { isGroupNode, isProductNode, schemaProduct, typesOf, type Deref } from './schema.ts';

interface Found {
  node: JsonObject;
  locator: string;
}

/** Walks a JSON-LD value, recording every object with its path. Bounded by depth and count. */
function walk(root: JsonValue, base: string, visit: (node: JsonObject, locator: string) => void, maxNodes: number): void {
  let seen = 0;
  const step = (v: JsonValue, path: string, depth: number): void => {
    if (depth > 32 || seen > maxNodes) return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => step(item, `${path}[${i}]`, depth + 1));
      return;
    }
    if (!isObject(v)) return;
    seen++;
    visit(v, path);
    for (const key of Object.keys(v)) {
      if (key === '@context') continue;
      const child = v[key]!;
      if (typeof child === 'object' && child !== null) step(child, `${path}/${key}`, depth + 1);
    }
  };
  step(root, base, 0);
}

/** Reads all JSON-LD blocks on the page. */
export function readJsonLd(page: Page, ctx: AdapterContext): { value: JsonValue; locator: string }[] {
  const scripts = page.scripts('application/ld+json');
  if (scripts.length > ctx.limits.maxJsonLdBlocks) {
    ctx.diagnostic('limit_reached', `read ${ctx.limits.maxJsonLdBlocks} of ${scripts.length} JSON-LD blocks`, 'json-ld');
  }
  const out: { value: JsonValue; locator: string }[] = [];
  scripts.slice(0, ctx.limits.maxJsonLdBlocks).forEach((script, i) => {
    const raw = script.rawText();
    if (raw.trim() === '') return;
    const value = ctx.parseJson(raw, `json-ld[${i}]`);
    if (value !== null) out.push({ value, locator: `json-ld[${i}]` });
  });
  return out;
}

/**
 * Finds the products in a set of schema.org documents. Variants listed in a ProductGroup's
 * `hasVariant`, or pointing at a group on the page with `isVariantOf` / `inProductGroupWithID`,
 * become that group's variants instead of separate products.
 */
export function schemaCandidates(
  docs: { value: JsonValue; locator: string }[],
  ctx: AdapterContext,
  method: 'json-ld' | 'microdata',
): ProductCandidate[] {
  const byId = new Map<string, JsonObject>();
  const products: Found[] = [];
  let crumbs: JsonObject | null = null;
  // Product nodes include variants, so the cap leaves room for one product's variants.
  const cap = ctx.limits.maxProducts * 2 + ctx.limits.maxVariants;
  for (const doc of docs) {
    walk(
      doc.value,
      doc.locator,
      (node, locator) => {
        const id = text(node['@id']);
        // Keep the fullest definition of an id: references are objects with only "@id".
        if (id !== null && Object.keys(node).length > 1) {
          const prior = byId.get(id);
          if (!prior || Object.keys(prior).length < Object.keys(node).length) byId.set(id, node);
        }
        if (isProductNode(node) && products.length < cap) products.push({ node, locator });
        if (crumbs === null && typesOf(node).includes('breadcrumblist')) crumbs = node;
      },
      ctx.limits.maxJsonNodes,
    );
  }

  const deref: Deref = (value) => {
    if (Array.isArray(value)) return value.map((v) => (isObject(v) && Object.keys(v).length === 1 ? (byId.get(text(v['@id']) ?? '') ?? v) : v));
    if (isObject(value) && Object.keys(value).length === 1) {
      const id = text(value['@id']);
      if (id !== null) return byId.get(id) ?? value;
    }
    return value;
  };

  // De-duplicate references: the same node may be reached from several places.
  const unique: Found[] = [];
  const seenNodes = new Set<JsonObject>();
  for (const f of products) {
    const node = (deref(f.node) as JsonObject | undefined) ?? f.node;
    if (seenNodes.has(node)) continue;
    // A bare reference to a product defined elsewhere is not a product of its own.
    if (Object.keys(f.node).length <= 2 && text(f.node['@id']) !== null && node === f.node) continue;
    seenNodes.add(node);
    unique.push({ node, locator: f.locator });
  }

  const groups = unique.filter((f) => isGroupNode(f.node));
  const consumed = new Set<JsonObject>();
  for (const g of groups) {
    for (const v of asList(deref(field(g.node, 'hasVariant')))) {
      const node = deref(v);
      if (isObject(node)) consumed.add(node);
    }
  }
  const extra = new Map<JsonObject, JsonObject[]>();
  for (const f of unique) {
    if (consumed.has(f.node) || isGroupNode(f.node)) continue;
    const parentRef = deref(field(f.node, 'isVariantOf'));
    const groupId = text(field(f.node, 'inProductGroupWithID'));
    const parent = groups.find(
      (g) =>
        (isObject(parentRef) && (parentRef === g.node || (text(parentRef['@id']) !== null && text(parentRef['@id']) === text(g.node['@id'])))) ||
        (groupId !== null && text(field(g.node, 'productGroupID')) === groupId),
    );
    if (parent) {
      consumed.add(f.node);
      extra.set(parent.node, [...(extra.get(parent.node) ?? []), f.node]);
    }
  }

  const out: ProductCandidate[] = [];
  for (const f of unique) {
    if (consumed.has(f.node)) continue;
    // Offers' itemOffered and similar nested Products are still products; ItemList pages yield many.
    out.push(schemaProduct(f.node, ctx, deref, method, f.locator, extra.get(f.node) ?? []));
  }
  // A page's BreadcrumbList is the category path of its one product, when the product has none.
  const only = out.length === 1 ? out[0]! : null;
  if (crumbs && only && !only.category?.length) {
    const path = breadcrumbPath(crumbs, deref, only.title ?? null);
    if (path.length > 0) only.category = path;
  }
  return out;
}

/** Names of a BreadcrumbList's items by position, without a leading "Home" or the product itself. */
function breadcrumbPath(list: JsonObject, deref: Deref, title: string | null): string[] {
  const items = asList(deref(field(list, 'itemListElement')))
    .slice(0, 30)
    .map((raw, i) => {
      const el = deref(raw);
      if (!isObject(el)) return null;
      const item = deref(field(el, 'item'));
      const name = text(field(el, 'name')) ?? (isObject(item) ? text(field(item, 'name')) : null);
      const pos = Number(text(field(el, 'position')) ?? i + 1);
      return name ? { name: name.trim(), pos: Number.isFinite(pos) ? pos : i + 1 } : null;
    })
    .filter((x): x is { name: string; pos: number } => x !== null && x.name !== '')
    .sort((a, b) => a.pos - b.pos)
    .map((x) => x.name);
  if (items[0] && /^(home|shop|start)$/i.test(items[0])) items.shift();
  const last = items[items.length - 1];
  if (last && title && last.toLowerCase() === title.trim().toLowerCase()) items.pop();
  return items.slice(0, 20);
}

/** True when the documents contain an ItemList or CollectionPage, i.e. a listing. */
export function hasListing(docs: { value: JsonValue }[]): boolean {
  let found = false;
  for (const doc of docs) {
    walk(
      doc.value,
      '',
      (node) => {
        const t = typesOf(node);
        if (t.includes('itemlist') || t.includes('collectionpage') || t.includes('offercatalog')) found = true;
      },
      5_000,
    );
  }
  return found;
}
