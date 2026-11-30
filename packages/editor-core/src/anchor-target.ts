import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';

import { markdownHeadingSlug, slugifyHeading } from './heading-slug.ts';

/**
 * Finds the block a URL fragment names in a mounted editor.
 *
 * Targets are looked up in the editor state, never by DOM id: `blockId` stays out of the DOM (and
 * so out of the clipboard and the Markdown source), an anchor cannot match an element of another
 * editor on the page, and a node view that re-renders its DOM needs no bookkeeping.
 */

/** The anchor a URL fragment names, or null for none. Malformed escapes are taken literally. */
export function anchorFromHash(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Position of the block an anchor names, or null. A `blockId` or a heading's explicit `anchorId`
 * wins. Otherwise the anchor may be a heading's Markdown slug (`markdownHeadingSlug`, with `-1`,
 * `-2`… for repeats), which is what links between Markdown files use, or the id `RenderDocument`
 * generates for it (`slugifyHeading`, with `-2`, `-3`…), so a link copied from a rendered page works.
 */
export function findAnchorPosition(doc: ProseMirrorNode, anchor: string): number | null {
  let exact: number | null = null;
  let byMarkdownSlug: number | null = null;
  let byRenderedSlug: number | null = null;
  const markdownCounts = new Map<string, number>();
  const renderedCounts = new Map<string, number>();

  doc.descendants((node, pos) => {
    if (exact !== null) return false;
    if (node.attrs.blockId === anchor) {
      exact = pos;
      return false;
    }
    if (node.type.name !== 'heading') return true;
    if (node.attrs.anchorId === anchor) {
      exact = pos;
      return false;
    }
    const slug = markdownHeadingSlug(node.textContent);
    const repeat = markdownCounts.get(slug) ?? 0;
    markdownCounts.set(slug, repeat + 1);
    if (byMarkdownSlug === null && (repeat === 0 ? slug : `${slug}-${repeat}`) === anchor) {
      byMarkdownSlug = pos;
    }
    const rendered = slugifyHeading(node.textContent);
    const seen = renderedCounts.get(rendered) ?? 0;
    renderedCounts.set(rendered, seen + 1);
    if (byRenderedSlug === null && (seen === 0 ? rendered : `${rendered}-${seen + 1}`) === anchor) {
      byRenderedSlug = pos;
    }
    return true;
  });

  return exact ?? byMarkdownSlug ?? byRenderedSlug;
}

/**
 * The element to scroll to for the block at `pos`: its own, or the nearest ancestor with a box when
 * it sits in a collapsed toggle. Null when nothing is laid out, as when a source view covers the
 * rich text.
 */
export function anchorElement(view: EditorView, pos: number): HTMLElement | null {
  const dom = view.nodeDOM(pos);
  let element =
    dom !== null && typeof dom === 'object' && (dom as Node).nodeType === 1 ? (dom as HTMLElement) : null;
  while (element && element !== view.dom) {
    if (element.getClientRects().length > 0) return element;
    element = element.parentElement;
  }
  return null;
}

/**
 * Scrolls to the block an anchor names. Returns whether there was one to scroll to. The scroll is
 * instant, so there is no motion to reduce; give targets a `scroll-margin-top` to clear a sticky
 * header (the bundled styles read `--rich-anchor-offset`).
 */
export function scrollToAnchor(view: EditorView, anchor: string): boolean {
  const pos = findAnchorPosition(view.state.doc, anchor);
  const element = pos === null ? null : anchorElement(view, pos);
  if (!element) return false;
  element.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
  return true;
}
