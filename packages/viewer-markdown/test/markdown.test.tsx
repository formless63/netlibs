// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { fixture, mount, registerCleanup, waitFor } from '../../../scripts/test-utils.tsx';
import { Markdown, MarkdownViewer } from '../src/index.ts';

registerCleanup();

describe('MarkdownViewer', () => {
  it('renders GFM and drops raw HTML and script links', async () => {
    const el = await mount(<MarkdownViewer source={new Blob([fixture('sample.md')])} />);
    await waitFor(() => el.querySelector('h1') !== null);
    expect(el.querySelector('table')).not.toBeNull();
    expect(el.querySelectorAll('input[type=checkbox]')).toHaveLength(2);
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(el.innerHTML).not.toContain('javascript:');
    const link = [...el.querySelectorAll('a')].find((a) => a.textContent === 'safe link')!;
    expect(link.rel).toBe('noopener noreferrer');
  });

  it('hands matching fences to codeRenderers with the exact source', async () => {
    const el = await mount(
      <Markdown
        codeRenderers={{ mermaid: ({ code }) => <output>{code}</output> }}
        content={'```mermaid\nflowchart LR\n  A --> B\n```\n\n```constructor\nx\n```'}
      />,
    );
    expect(el.querySelector('output')?.textContent).toBe('flowchart LR\n  A --> B');
    expect(el.querySelectorAll('.fv-md-code')).toHaveLength(1);
  });

  it('still filters schemes after transformUrl', async () => {
    const el = await mount(
      <Markdown
        content='[a](one) ![b](two)'
        transformUrl={(url) => (url === 'one' ? 'javascript:alert(1)' : `/base/${url}`)}
      />,
    );
    expect(el.innerHTML).not.toContain('javascript:');
    expect(el.querySelector('img')?.getAttribute('src')).toBe('/base/two');
  });
});

describe('sandboxed Mermaid', () => {
  it('forces SVG text labels, because the projection removes HTML labels', async () => {
    const { SANDBOXED_MERMAID_CONFIG } = await import('../src/mermaid.tsx');
    expect(SANDBOXED_MERMAID_CONFIG.securityLevel).toBe('strict');
    expect(SANDBOXED_MERMAID_CONFIG.htmlLabels).toBe(false);
    expect(SANDBOXED_MERMAID_CONFIG.flowchart.htmlLabels).toBe(false);
  });

  it('removes executable SVG content and blocks network access', async () => {
    const { buildMermaidSandboxDocument } = await import('../src/mermaid.tsx');
    const document = buildMermaidSandboxDocument(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject>unsafe</foreignObject><text>Visible label</text><a href="https://example.invalid">link</a><path onclick="alert(1)" d="M0 0"/></svg>',
    );
    expect(document).toContain("default-src 'none'");
    expect(document).not.toContain('<script');
    expect(document).not.toContain('<foreignObject');
    expect(document).not.toContain('https://example.invalid');
    expect(document).not.toContain('onclick=');
    expect(document).toContain('<text>Visible label</text>');
  });

  it('renders into an empty sandbox, and says so when the source is blank', async () => {
    const { SandboxedMermaidDiagram } = await import('../src/mermaid.tsx');
    const blank = await mount(<SandboxedMermaidDiagram code='  ' />);
    expect(blank.querySelector('[role="alert"]')?.textContent).toContain('Add Mermaid source');

    const el = await mount(<SandboxedMermaidDiagram code={'flowchart LR\n  A --> B'} />);
    await waitFor(() => el.querySelector('iframe, [role="alert"]') !== null, 15_000);
    const frame = el.querySelector('iframe');
    // jsdom cannot lay out text, so mermaid may refuse; either way nothing is inlined.
    if (frame) {
      expect(frame.getAttribute('sandbox')).toBe('');
      expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
    }
    expect(el.querySelector('svg')).toBeNull();
  });
});
