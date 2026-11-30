'use client';

import { useEffect, useId, useState } from 'react';

import type { MarkdownCodeRendererProps } from './markdown.tsx';

type MermaidConfig = Parameters<(typeof import('mermaid'))['default']['initialize']>[0];

const INLINE_CONFIG: MermaidConfig = {
  startOnLoad: false,
  theme: 'neutral',
  // `strict` escapes label HTML and disables click handlers. The documents
  // are untrusted, so this must not be loosened.
  securityLevel: 'strict',
  // mermaid 12 defaults to ELK; dagre + classic keeps existing diagrams
  // laid out the way their authors saw them.
  layout: 'dagre',
  look: 'classic',
};

/**
 * Configuration for {@link SandboxedMermaidDiagram}. Mermaid 12 switched the
 * defaults to the bundled ELK layout and the `neo` look; dagre lays out on the
 * main thread in milliseconds where ELK can block for seconds on a large
 * flowchart (mermaid#8777). Labels are SVG text because the sandbox projection
 * removes `foreignObject`, which is where HTML labels live. Diagram front
 * matter still overrides these per diagram.
 */
export const SANDBOXED_MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict',
  suppressErrorRendering: true,
  layout: 'dagre',
  look: 'classic',
  theme: 'default',
  htmlLabels: false,
  flowchart: {
    htmlLabels: false,
  },
} as const;

// mermaid's configuration is global. Re-initialise only when the other
// renderer used it last.
let applied: object | null = null;

async function renderMermaid(id: string, code: string, config: MermaidConfig): Promise<string> {
  const mermaid = (await import('mermaid')).default;
  if (applied !== config) {
    mermaid.initialize(config);
    applied = config;
  }
  try {
    return (await mermaid.render(id, code)).svg;
  } finally {
    // mermaid leaves its measuring node behind when a diagram fails to parse.
    document.getElementById(`d${id}`)?.remove();
  }
}

/** Mermaid renderer for `codeRenderers`. Needs the optional `mermaid` peer. */
export function MermaidDiagram({ code }: MarkdownCodeRendererProps) {
  const id = `fv-mmd-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    renderMermaid(id, code, INLINE_CONFIG).then(
      (result) => {
        if (!cancelled) setSvg(result);
      },
      (error: unknown) => {
        console.error('[viewers] mermaid diagram failed', error);
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [code, id]);

  if (failed || svg === null) return <pre className='fv-md-diagram-source'>{code}</pre>;
  // Safe sink: mermaid's own sanitised output under securityLevel 'strict'.
  return <div className='fv-md-diagram' dangerouslySetInnerHTML={{ __html: svg }} />;
}

const SANDBOX_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

function stripUnsafeSvgContent(svg: string): string {
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (parsed.querySelector('parsererror')) throw new Error('Mermaid returned invalid SVG');

  for (const element of parsed.querySelectorAll(
    'script, foreignObject, iframe, object, embed, audio, video',
  )) {
    element.remove();
  }
  for (const element of parsed.querySelectorAll('*')) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim().toLowerCase();
      if (
        name.startsWith('on') ||
        ((name === 'href' || name === 'xlink:href') &&
          (value.startsWith('javascript:') ||
            value.startsWith('data:text/html') ||
            value.startsWith('http:') ||
            value.startsWith('https:') ||
            value.startsWith('//')))
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  return new XMLSerializer().serializeToString(parsed.documentElement);
}

/**
 * The document {@link SandboxedMermaidDiagram} puts in its frame: the SVG with
 * scripts, `foreignObject`, embedded content, event handlers and remote links
 * removed, under a policy that blocks every request. Browser only (DOMParser).
 */
export function buildMermaidSandboxDocument(svg: string): string {
  const safeSvg = stripUnsafeSvgContent(svg);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"><style>html,body{margin:0;padding:0;background:transparent}svg{display:block;max-width:100%;height:auto;margin:auto}</style></head><body>${safeSvg}</body></html>`;
}

export interface SandboxedMermaidDiagramProps {
  code: string;
  className?: string | undefined;
  /** Accessible name of the frame. */
  title?: string | undefined;
  /** Shown while `code` is blank. */
  emptyMessage?: string | undefined;
  /** Shown when the diagram does not parse. */
  errorMessage?: string | undefined;
}

/**
 * A Mermaid diagram projected into an iframe with an empty `sandbox` and a
 * no-network policy, for diagrams whose source is being typed or is otherwise
 * not trusted at all. Stricter than {@link MermaidDiagram}, which inlines
 * mermaid's own `strict` output: here nothing the SVG contains can run, load
 * or style the host page. Needs the optional `mermaid` peer.
 */
export function SandboxedMermaidDiagram({
  code,
  className,
  title = 'Mermaid diagram preview',
  emptyMessage = 'Add Mermaid source to preview this diagram.',
  errorMessage = 'This Mermaid diagram could not be rendered.',
}: SandboxedMermaidDiagramProps) {
  const id = `fv-mmds-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const [state, setState] = useState<{
    code: string;
    document: string | null;
    failed: boolean;
  }>({ code: '', document: null, failed: false });

  useEffect(() => {
    let cancelled = false;
    if (!code.trim()) return;
    renderMermaid(id, code, SANDBOXED_MERMAID_CONFIG)
      .then((svg) => buildMermaidSandboxDocument(svg))
      .then(
        (document) => {
          if (!cancelled) setState({ code, document, failed: false });
        },
        () => {
          if (!cancelled) setState({ code, document: null, failed: true });
        },
      );
    return () => {
      cancelled = true;
    };
  }, [code, id]);

  const current = state.code === code ? state : null;
  const classes = (extra: string) => (className ? `${extra} ${className}` : extra);
  if (!code.trim() || current?.failed) {
    return (
      <p className={classes('fv-md-diagram-message')} data-fv-error='' role='alert'>
        {code.trim() ? errorMessage : emptyMessage}
      </p>
    );
  }
  if (!current?.document) {
    return (
      <p className={classes('fv-md-diagram-message')} role='status'>
        Rendering diagram…
      </p>
    );
  }
  return (
    <iframe
      className={classes('fv-md-diagram-frame')}
      loading='lazy'
      referrerPolicy='no-referrer'
      sandbox=''
      srcDoc={current.document}
      title={title}
    />
  );
}
