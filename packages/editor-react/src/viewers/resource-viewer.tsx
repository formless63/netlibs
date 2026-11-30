import {
  FileViewer,
  ViewerProvider,
  useViewerContext,
  type ViewerAdapter,
  type ViewerRegistry
} from '@formless63/viewers';

import { isSafeMediaUrl, type RichViewerKind } from '@formless63/editor-core';

import { getDefaultRichViewerRegistry, richViewerKeyForKind } from './registry.ts';

export interface RichResourceViewerProps {
  kind: RichViewerKind;
  src: string;
  title: string;
  sizeBytes?: number | null;
  className?: string;
  /**
   * Viewers to render with. Default: an outer `ViewerProvider`'s registry when it has one,
   * otherwise every viewer in `@formless63/viewers`.
   */
  registry?: ViewerRegistry;
  /** How viewers read the file (credentials, size ceiling). Default: an outer provider's. */
  adapter?: ViewerAdapter;
  /** Fill the parent's height instead of keeping the file's shape. */
  fill?: boolean;
  /** Ask before loading files larger than this. `null` never asks. Default 50 MB. */
  sizeGuardBytes?: number | null;
}

function MediaFallback({ title }: Pick<RichResourceViewerProps, 'title'>) {
  return <p role='status'>Preview unavailable for {title}.</p>;
}

/**
 * A resource preview: `@formless63/viewers`' `FileViewer`, which loads the viewer for `kind` when
 * the frame nears the viewport, guards large files and degrades to open/download links. URLs that
 * are not root-relative, http(s) or blob never reach a viewer.
 */
export function RichResourceViewer({
  kind,
  src,
  title,
  sizeBytes,
  className,
  registry,
  adapter,
  fill = false,
  sizeGuardBytes
}: RichResourceViewerProps) {
  const outer = useViewerContext();
  if (!isSafeMediaUrl(src)) return <MediaFallback title={title} />;
  const effectiveRegistry =
    registry ??
    (outer.registry.definitions.length > 0 ? outer.registry : getDefaultRichViewerRegistry());

  return (
    <ViewerProvider adapter={adapter} registry={effectiveRegistry}>
      <FileViewer
        aspectRatio={fill ? 'fill' : undefined}
        className={className}
        name={title}
        sizeBytes={sizeBytes ?? undefined}
        sizeGuardBytes={sizeGuardBytes}
        source={src}
        viewerKey={richViewerKeyForKind(kind)}
      />
    </ViewerProvider>
  );
}
