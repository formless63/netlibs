import { is, selectAll, selectOne } from 'css-select';
import type { AnyNode, Document, Element } from 'domhandler';
import { parseDocument } from 'htmlparser2';

/**
 * A read-only view of one element. Text never includes `<script>`, `<style>` or `<template>`
 * content, and nothing in the page is ever executed.
 */
export interface PageElement {
  readonly tag: string;
  attr(name: string): string | null;
  /** Visible text with whitespace collapsed. */
  text(): string;
  /** Raw text content of a `<script>` element (or any element), unmodified. */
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

function textOf(node: AnyNode, out: string[], skipHidden: boolean): void {
  if (node.type === 'text') {
    out.push((node as unknown as { data: string }).data);
    return;
  }
  if (node.type === 'tag' || node.type === 'script' || node.type === 'style' || node.type === 'root') {
    const el = node as Element;
    if (skipHidden && el.name && HIDDEN.has(el.name)) return;
    for (const child of el.children) textOf(child, out, skipHidden);
  }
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
    const out: string[] = [];
    textOf(this.#el, out, true);
    return out.join(' ').replace(/\s+/g, ' ').trim();
  }
  rawText(): string {
    const out: string[] = [];
    textOf(this.#el, out, false);
    return out.join('');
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

export class PageView implements Page {
  readonly url: string;
  readonly html: string;
  readonly #doc: Document;
  readonly #cache = new Map<string, PageElement[]>();
  constructor(url: string, html: string) {
    this.url = url;
    this.html = html;
    this.#doc = parseDocument(html, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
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
}
