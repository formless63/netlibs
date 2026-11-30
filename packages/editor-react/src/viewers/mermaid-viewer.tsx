import {
  buildMermaidSandboxDocument,
  SandboxedMermaidDiagram,
  SANDBOXED_MERMAID_CONFIG
} from '@formless63/viewer-markdown/mermaid';

export interface RichMermaidViewerProps {
  source: string;
  className?: string;
}

/** @deprecated Use `SANDBOXED_MERMAID_CONFIG` from `@formless63/viewer-markdown/mermaid`. */
export const RICH_MERMAID_CONFIG = SANDBOXED_MERMAID_CONFIG;

/** @deprecated Use `buildMermaidSandboxDocument` from `@formless63/viewer-markdown/mermaid`. */
export const buildRichMermaidSandboxDocument: (svg: string) => string = buildMermaidSandboxDocument;

/**
 * A Mermaid diagram in an empty-sandbox frame with no network access
 * (`@formless63/viewer-markdown`'s `SandboxedMermaidDiagram`). Needs the optional `mermaid` peer.
 */
export function RichMermaidViewer({ source, className }: RichMermaidViewerProps) {
  return <SandboxedMermaidDiagram className={className} code={source} />;
}
