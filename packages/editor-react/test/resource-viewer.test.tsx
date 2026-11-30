import './test-dom.ts';

import { richViewerKindForFilename, type RichViewerKind } from '@formless63/editor-core';
import {
  createDefaultRegistry,
  createViewerRegistry,
  ViewerProvider,
  type ViewerDefinition,
  type ViewerProps
} from '@formless63/viewers';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';

import { RichTextEditor } from '../src/index.ts';
import {
  configurePdfPreview,
  getPdfPreviewConfig,
  RichPdfViewer,
  RichResourceViewer,
  richViewerKeyForKind
} from '../src/viewers/index.ts';
import { testResolver } from './resolver.ts';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let roots: Array<{ root: Root; host: HTMLElement }> = [];
const settle = (ms = 30) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

async function mount(node: ReactElement): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push({ root, host });
  await act(async () => root.render(node));
  await settle();
  return host;
}

afterEach(async () => {
  for (const { root, host } of roots) {
    await act(async () => root.unmount());
    host.remove();
  }
  roots = [];
});

/** A registry whose viewers render their props instead of loading an engine. */
const seen: ViewerProps[] = [];
function fakeRegistry(keys: readonly string[]) {
  return createViewerRegistry(
    keys.map(
      (key): ViewerDefinition => ({
        key,
        label: key,
        extensions: [],
        contentTypes: [],
        load: async () => ({
          default: (props: ViewerProps) => {
            seen.push(props);
            return <output data-fake-viewer={key}>{String(props.source)}</output>;
          }
        })
      })
    )
  );
}

const ALL_KINDS: readonly RichViewerKind[] = [
  'image',
  'pdf',
  'audio',
  'video',
  'stl',
  'mesh',
  'gltf',
  'kicad',
  'gerber',
  'lbx'
];

describe('RichResourceViewer', () => {
  it('renders every kind with a @formless63/viewers viewer', () => {
    const registry = createDefaultRegistry();
    for (const kind of ALL_KINDS) {
      const key = richViewerKeyForKind(kind);
      expect(registry.get(key)?.key).toBe(key);
      const html = renderToString(
        <RichResourceViewer kind={kind} src={`/media/${kind}`} title={`file.${kind}`} />
      );
      // Server render reserves the frame and loads no viewer.
      expect(html).toContain(`data-fv-frame="${key}"`);
      expect(html).not.toContain('data-fv-viewer');
    }
  });

  it('previews exactly what the registry renders under the same name', () => {
    const registry = createDefaultRegistry();
    // Formats the editor leaves as cards on purpose: SVG and BMP only preview where the host
    // serves them inline safely; the rest are documents, not attachments.
    const skipped = new Set(['svg', 'bmp', 'md', 'markdown', 'html', 'htm']);
    for (const definition of registry.definitions) {
      for (const extension of definition.extensions) {
        const kind = richViewerKindForFilename(`file.${extension}`);
        if (kind === null) {
          expect(
            skipped.has(extension) || definition.key === 'text',
            `${extension} (${definition.key}) has no editor preview`
          ).toBe(true);
          continue;
        }
        expect(richViewerKeyForKind(kind), extension).toBe(definition.key);
      }
    }
  });

  it('never hands an unsafe URL to a viewer', async () => {
    const host = await mount(
      <RichResourceViewer kind='pdf' src='javascript:alert(1)' title='x.pdf' />
    );
    expect(host.textContent).toContain('Preview unavailable for x.pdf');
    expect(host.querySelector('[data-fv-frame]')).toBeNull();
  });

  it('loads the viewer for the kind, stl through the mesh viewer', async () => {
    seen.length = 0;
    const registry = fakeRegistry(['mesh', 'kicad']);
    const host = await mount(
      <>
        <RichResourceViewer kind='stl' registry={registry} src='/m/1' title='part.stl' />
        <RichResourceViewer kind='kicad' registry={registry} src='/m/2' title='main.kicad_pcb' />
      </>
    );
    await settle(50);
    expect(host.querySelector('[data-fake-viewer="mesh"]')?.textContent).toBe('/m/1');
    expect(host.querySelector('[data-fake-viewer="kicad"]')?.textContent).toBe('/m/2');
    expect(seen.map((props) => props.name)).toEqual(['part.stl', 'main.kicad_pcb']);
  });

  it('uses an outer provider’s registry and adapter when it is given none', async () => {
    seen.length = 0;
    const host = await mount(
      <ViewerProvider registry={fakeRegistry(['lbx'])}>
        <RichResourceViewer kind='lbx' src='/m/3' title='cable.lbx' />
      </ViewerProvider>
    );
    await settle(50);
    expect(host.querySelector('[data-fake-viewer="lbx"]')).not.toBeNull();
  });

  it('asks before loading a large file, and fills a pinned height', async () => {
    const host = await mount(
      <RichResourceViewer
        fill
        kind='gltf'
        registry={fakeRegistry(['gltf'])}
        sizeBytes={60 * 1024 * 1024}
        src='/m/4'
        title='robot.glb'
      />
    );
    expect(host.querySelector('.fv-frame-fill')).not.toBeNull();
    expect(host.querySelector('[data-fake-viewer]')).toBeNull();
    const button = host.querySelector('button');
    expect(button?.textContent).toContain('Load preview');
    await act(async () => button?.click());
    await settle(50);
    expect(host.querySelector('[data-fake-viewer="gltf"]')).not.toBeNull();
  });
});

describe('deprecated PDF entry points', () => {
  it('still accept their arguments and render through the PDF viewer', () => {
    configurePdfPreview({ workerSrc: '/old/pdf.worker.mjs' });
    expect(getPdfPreviewConfig()?.workerSrc).toBe('/old/pdf.worker.mjs');
    expect(renderToString(<RichPdfViewer src='/m/5' title='a.pdf' />)).toContain(
      'data-fv-frame="pdf"'
    );
  });
});

describe('RichTextEditor previews', () => {
  it('mounts a file preview with the host registry', async () => {
    seen.length = 0;
    const content = {
      type: 'doc',
      content: [
        {
          type: 'resourceCard',
          attrs: {
            resourceId: '44444444-4444-4444-8444-444444444444',
            title: 'board.kicad_pcb',
            kind: 'file',
            selector: 'live',
            presentation: 'preview'
          }
        }
      ]
    };
    const host = await mount(
      <RichTextEditor
        documentId='preview'
        initialContent={content}
        onSave={async () => ({ version: 2 })}
        resolver={testResolver}
        version={1}
        viewerRegistry={fakeRegistry(['kicad'])}
      />
    );
    await settle(100);
    const viewer = host.querySelector('.rich-file-preview-slot [data-fake-viewer="kicad"]');
    expect(viewer?.textContent).toBe('/media/44444444-4444-4444-8444-444444444444');
  });
});
