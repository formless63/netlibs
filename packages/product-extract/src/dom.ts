import { is, selectAll, selectOne } from 'css-select';
import type { AnyNode, Document, Element } from 'domhandler';
import { Parser, parseDocument } from 'htmlparser2';

/**
 * A read-only view of one element. Text never includes `<script>`, `<style>` or `<template>`
 * content, and nothing in the page is ever executed.
 */
export interface PageElement {
  readonly tag: string;
  attr(name: string): string | null;
  /** Visible text with whitespace collapsed, cut at the page's text limit. */
  text(): string;
  /** Raw text content of a `<script>` element (or any element), unmodified, cut at the JSON length limit. */
  rawText(): string;
  all(selector: string): PageElement[];
  first(selector: string): PageElement | null;
  parent(): PageElement | null;
  closest(selector: string): PageElement | null;
  is(selector: string): boolean;
}

/** The parsed page handed to adapters. */
export interface Page {
  readonly url: string;
  readonly html: string;
  all(selector: string): PageElement[];
  first(selector: string): PageElement | null;
  /** `<meta property|name|itemprop="…" content>` values in document order. */
  meta(name: string): string[];
  /** Raw contents of inline `<script>` elements, optionally filtered by `type`. */
  scripts(type?: string): PageElement[];
  /** HTML comments (Squarespace and others mark pages with one). */
  comments(): string[];
}

const HIDDEN = new Set(['script', 'style', 'template', 'noscript']);

const hasChildren = (node: AnyNode): node is Element | Document =>
  node.type === 'tag' || node.type === 'script' || node.type === 'style' || node.type === 'root';

/** Iterative text collection, stopping once `cap` characters are gathered. */
function collectText(root: AnyNode, skipHidden: boolean, cap: number, separator: string): string {
  const out: string[] = [];
  let length = 0;
  const stack: AnyNode[] = [root];
  while (stack.length > 0 && length < cap) {
    const node = stack.pop()!;
    if (node.type === 'text') {
      const data = (node as unknown as { data: string }).data;
      out.push(data);
      length += data.length + separator.length;
      continue;
    }
    if (!hasChildren(node)) continue;
    if (skipHidden && node !== root && 'name' in node && HIDDEN.has(node.name)) continue;
    const children = node.children;
    for (let k = children.length - 1; k >= 0; k--) stack.push(children[k]!);
  }
  const joined = out.join(separator);
  return joined.length > cap ? joined.slice(0, cap) : joined;
}

class ElementView implements PageElement {
  readonly #el: Element;
  readonly #page: PageView;
  constructor(el: Element, page: PageView) {
    this.#el = el;
    this.#page = page;
  }
  get tag(): string {
    return this.#el.name.toLowerCase();
  }
  attr(name: string): string | null {
    const v = this.#el.attribs[name.toLowerCase()];
    return v === undefined ? null : v;
  }
  text(): string {
    return collectText(this.#el, true, this.#page.textCap, ' ').replace(/\s+/g, ' ').trim();
  }
  rawText(): string {
    return collectText(this.#el, false, this.#page.rawCap, '');
  }
  all(selector: string): PageElement[] {
    return this.#page.select(selector, this.#el);
  }
  first(selector: string): PageElement | null {
    return this.#page.selectFirst(selector, this.#el);
  }
  parent(): PageElement | null {
    const p = this.#el.parent;
    return p && p.type !== 'root' ? new ElementView(p as Element, this.#page) : null;
  }
  closest(selector: string): PageElement | null {
    let node: Element | null = this.#el;
    while (node && (node.type as string) !== 'root') {
      if (this.#page.matches(node, selector)) return new ElementView(node, this.#page);
      node = node.parent as Element | null;
    }
    return null;
  }
  is(selector: string): boolean {
    return this.#page.matches(this.#el, selector);
  }
  static same(a: PageElement, b: PageElement): boolean {
    return a instanceof ElementView && b instanceof ElementView && a.#el === b.#el;
  }
}

/** Whether two views wrap the same element. */
export const sameElement = (a: PageElement | null, b: PageElement | null): boolean =>
  a !== null && b !== null && ElementView.same(a, b);

/** One microdata item: its element, whether it is itself a property, and its own properties. */
export interface ItemScope {
  element: PageElement;
  isProperty: boolean;
  props: { names: string[]; element: PageElement; scope: number | null }[];
}

const PARSE_OPTIONS = { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true } as const;

const TOO_DEEP = Symbol('too deep');

/**
 * Whether any element in `html` nests deeper than `maxDepth`, using the same parser and options
 * that build the page, so the answer is exactly the depth the tree would have. One streaming
 * pass with a counter and no tree; it stops at the first element that is too deep.
 */
export function exceedsDepth(html: string, maxDepth: number): boolean {
  let depth = 0;
  const parser = new Parser(
    {
      onopentag() {
        if (++depth > maxDepth) throw TOO_DEEP;
      },
      onclosetag() {
        depth--;
      },
    },
    PARSE_OPTIONS,
  );
  try {
    parser.end(html);
  } catch (error) {
    if (error === TOO_DEEP) return true;
    throw error;
  }
  return false;
}

export interface PageLimits {
  /** Longest text returned by `text()`. */
  textCap: number;
  /** Longest text returned by `rawText()`. */
  rawCap: number;
}

export class PageView implements Page {
  readonly url: string;
  readonly html: string;
  readonly textCap: number;
  readonly rawCap: number;
  readonly #doc: Document;
  readonly #cache = new Map<string, PageElement[]>();
  constructor(url: string, html: string, limits: PageLimits) {
    this.url = url;
    this.html = html;
    this.textCap = limits.textCap;
    this.rawCap = limits.rawCap;
    this.#doc = parseDocument(html, PARSE_OPTIONS);
  }
  select(selector: string, root: AnyNode): PageElement[] {
    try {
      return selectAll<AnyNode, Element>(selector, root).map((el) => new ElementView(el, this));
    } catch {
      return [];
    }
  }
  selectFirst(selector: string, root: AnyNode): PageElement | null {
    try {
      const el = selectOne<AnyNode, Element>(selector, root);
      return el ? new ElementView(el, this) : null;
    } catch {
      return null;
    }
  }
  matches(el: Element, selector: string): boolean {
    try {
      return is<AnyNode, Element>(el, selector);
    } catch {
      return false;
    }
  }
  all(selector: string): PageElement[] {
    const hit = this.#cache.get(selector);
    if (hit) return hit;
    const found = this.select(selector, this.#doc);
    this.#cache.set(selector, found);
    return found;
  }
  first(selector: string): PageElement | null {
    return this.all(selector)[0] ?? null;
  }
  meta(name: string): string[] {
    const want = name.toLowerCase();
    const out: string[] = [];
    for (const el of this.all('meta[content]')) {
      const key = (el.attr('property') ?? el.attr('name') ?? el.attr('itemprop') ?? '').toLowerCase();
      if (key === want) out.push(el.attr('content') ?? '');
    }
    return out;
  }
  scripts(type?: string): PageElement[] {
    const all = this.all('script');
    if (type === undefined) return all.filter((el) => el.attr('src') === null);
    const want = type.toLowerCase();
    return all.filter((el) => (el.attr('type') ?? '').split(';')[0]!.trim().toLowerCase() === want);
  }
  comments(): string[] {
    const out: string[] = [];
    const walk = (node: AnyNode, depth: number): void => {
      if (depth > 6 || out.length >= 20) return;
      if (node.type === 'comment') out.push((node as unknown as { data: string }).data);
      else if ('children' in node) for (const child of (node as Element).children) walk(child, depth + 1);
    };
    walk(this.#doc, 0);
    return out;
  }
  /**
   * Every `itemscope` and the `itemprop` elements it owns, found in one walk of the document.
   * Stops after `maxScopes` scopes and `maxProps` properties.
   */
  itemScopes(maxScopes: number, maxProps: number): ItemScope[] {
    const scopes: ItemScope[] = [];
    let props = 0;
    const stack: [AnyNode, number | null][] = [[this.#doc, null]];
    while (stack.length > 0) {
      const [node, owner] = stack.pop()!;
      if (!hasChildren(node)) continue;
      let inner = owner;
      if (node.type !== 'root') {
        const el = node as Element;
        const itemprop = el.attribs['itemprop'];
        const isScope = el.attribs['itemscope'] !== undefined;
        let own: number | null = null;
        if (isScope && scopes.length < maxScopes) {
          own = scopes.length;
          scopes.push({ element: new ElementView(el, this), isProperty: itemprop !== undefined && owner !== null, props: [] });
          inner = own;
        }
        if (itemprop !== undefined && owner !== null && props < maxProps) {
          props++;
          const names = itemprop.trim().split(/\s+/).filter(Boolean);
          scopes[owner]!.props.push({ names, element: new ElementView(el, this), scope: own });
        }
      }
      const children = node.children;
      for (let k = children.length - 1; k >= 0; k--) stack.push([children[k]!, inner]);
    }
    return scopes;
  }
}
