import { anchorFromHash, scrollToAnchor } from '@formless63/editor-core';
import type { Editor } from '@tiptap/react';
import { useCallback, useEffect, useRef } from 'react';

/**
 * Router-neutral scrolling to the block or heading a URL fragment names.
 *
 * A router's own hash scrolling looks for a DOM id, once, before the editor has mounted its
 * content, and block ids are never in the DOM. This hook finds the target in the editor state
 * instead (`scrollToAnchor`) on mount, on Back and Forward between fragments of one page
 * (`popstate`), on a typed fragment (`hashchange`), and on every navigation the host reports
 * through `subscribe`. The target is held in place while images and previews above it load, until
 * the reader scrolls, clicks or types.
 */
export interface AnchorScrollOptions {
  /** The current fragment. Default `window.location.hash`. */
  getHash?: () => string;
  /**
   * Identifies the current history entry, so an editor that remounts within an entry the reader
   * has already moved away from does not jump back. Default `history.state.key`, else the URL.
   */
  entryKey?: () => string;
  /**
   * Subscribes to the host router's completed navigations (for TanStack Router,
   * `router.subscribe('onRendered', ...)`) and reports the new fragment. Returns an unsubscribe
   * function. Without it, fragment changes are seen through `popstate` and `hashchange` only.
   */
  subscribe?: (onNavigated: (hash: string) => void) => () => void;
  /** How long a target is held in place while the page settles, in ms. Default 2000. */
  settleMs?: number;
}

const DEFAULT_SETTLE_MS = 2000;
const READER_INPUT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * The history entry whose target the reader has scrolled, clicked or typed away from. At module
 * scope because the component that remounts is the one that would have to remember.
 */
let leftEntry: string | null = null;

function defaultEntryKey(): string {
  const state: unknown = window.history.state;
  const key =
    state !== null && typeof state === 'object' ? (state as { key?: unknown }).key : undefined;
  return typeof key === 'string' ? key : window.location.href;
}

/**
 * Scrolls `editor` to `anchor` and holds it there while the page settles. Returns a function that
 * stops holding. Returns null, without scrolling, when the editor has no such target.
 */
export function holdAnchorTarget(
  editor: Editor,
  anchor: string,
  options: { settleMs?: number; onReaderInput?: () => void } = {}
): (() => void) | null {
  if (editor.isDestroyed || !scrollToAnchor(editor.view, anchor)) return null;
  const rescroll = () => {
    if (!editor.isDestroyed) scrollToAnchor(editor.view, anchor);
  };
  const observer = new ResizeObserver(rescroll);
  observer.observe(editor.view.dom);
  observer.observe(document.body);
  const input = new AbortController();
  const stop = () => {
    clearTimeout(timer);
    observer.disconnect();
    input.abort();
  };
  const timer = setTimeout(stop, options.settleMs ?? DEFAULT_SETTLE_MS);
  // Focus moving to the caret or a popover can scroll the page away after the click that asked
  // for the target. Until the reader takes over, put the target back; scrolling to where it
  // already is fires no event.
  window.addEventListener('scroll', rescroll, { passive: true, signal: input.signal });
  for (const type of READER_INPUT_EVENTS) {
    window.addEventListener(
      type,
      () => {
        options.onReaderInput?.();
        stop();
      },
      { capture: true, passive: true, signal: input.signal }
    );
  }
  return stop;
}

/**
 * Follows the URL fragment for `editor` (see `AnchorScrollOptions`). Returns a function that
 * scrolls to an anchor without navigating, for a link to the fragment the URL already has; pass
 * null to stop holding a target. Pass `enabled: false` to do nothing.
 */
export function useAnchorScroll(
  editor: Editor | null,
  options: AnchorScrollOptions & { enabled?: boolean } = {}
): (anchor: string | null) => void {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const stopRef = useRef<() => void>(() => {});
  const enabled = options.enabled ?? true;

  const entryKey = useCallback(() => (optionsRef.current.entryKey ?? defaultEntryKey)(), []);

  const follow = useCallback(
    (anchor: string | null) => {
      stopRef.current();
      stopRef.current = () => {};
      if (!editor || anchor === null) return;
      const entry = entryKey();
      const stop = holdAnchorTarget(editor, anchor, {
        settleMs: optionsRef.current.settleMs,
        onReaderInput: () => {
          leftEntry = entry;
        }
      });
      if (stop) stopRef.current = stop;
    },
    [editor, entryKey]
  );

  useEffect(() => {
    if (!editor || !enabled) return;
    const getHash = () => (optionsRef.current.getHash ?? (() => window.location.hash))();
    if (entryKey() !== leftEntry) follow(anchorFromHash(getHash()));
    const unsubscribe =
      optionsRef.current.subscribe?.((hash) => follow(anchorFromHash(hash))) ?? (() => {});
    // Back and Forward between entries of one page differ only in the fragment. A router renders
    // nothing for that, and the browser fires `popstate` (or `hashchange` for a typed fragment).
    // Another page is the router's: its own editor scrolls once it renders. The next frame is after
    // the browser's own scroll restoration.
    const page = `${window.location.pathname}${window.location.search}`;
    const onHistory = () =>
      requestAnimationFrame(() => {
        if (`${window.location.pathname}${window.location.search}` !== page) return;
        follow(anchorFromHash(window.location.hash));
      });
    window.addEventListener('popstate', onHistory);
    window.addEventListener('hashchange', onHistory);
    return () => {
      unsubscribe();
      window.removeEventListener('popstate', onHistory);
      window.removeEventListener('hashchange', onHistory);
      stopRef.current();
      // Coming back to the entry later starts at its target again.
      if (entryKey() !== leftEntry) leftEntry = null;
    };
  }, [editor, enabled, entryKey, follow]);

  return follow;
}

export { navigationStaysOnPage } from '@formless63/editor-core/model';
