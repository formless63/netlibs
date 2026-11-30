import { RichResourceViewer } from './resource-viewer.tsx';

export interface RichPdfViewerProps {
  src: string;
  title: string;
  className?: string;
}

/**
 * @deprecated Render `RichResourceViewer` with `kind='pdf'`, or `@formless63/viewer-pdf`'s
 * `PdfViewer`. Kept as that call.
 */
export function RichPdfViewer({ src, title, className }: RichPdfViewerProps) {
  return <RichResourceViewer className={className} kind='pdf' src={src} title={title} />;
}
