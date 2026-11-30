import { createDefaultRegistry, type ViewerRegistry } from '@formless63/viewers';

import type { RichViewerKind } from '@formless63/editor-core';

let defaultRegistry: ViewerRegistry | null = null;

/**
 * The registry editor previews use when the host supplies none: every viewer in
 * `@formless63/viewers`. Building it imports no viewer; each loads when a file
 * of its kind is shown.
 */
export function getDefaultRichViewerRegistry(): ViewerRegistry {
  defaultRegistry ??= createDefaultRegistry();
  return defaultRegistry;
}

/** The `@formless63/viewers` key that renders a preview kind. */
export function richViewerKeyForKind(kind: RichViewerKind): string {
  return kind === 'stl' ? 'mesh' : kind;
}
