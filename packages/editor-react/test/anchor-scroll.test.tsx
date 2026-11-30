import './test-dom.ts';

import { richLinkAttrsForHref, type EditorDocument } from '@formless63/editor-core';
import { afterEach, describe, expect, it } from 'bun:test';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { navigationStaysOnPage, RichTextEditor } from '../src/index.ts';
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

const linkDoc = (href: string): EditorDocument => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2, anchorId: 'intro' }, content: [{ type: 'text', text: 'Intro' }] },
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'jump', marks: [{ type: 'link', attrs: richLinkAttrsForHref(href) }] }]
    }
  ]
});

async function clickLink(host: HTMLElement): Promise<void> {
  const anchor = host.querySelector<HTMLAnchorElement>('.ProseMirror a');
  if (!anchor) throw new Error('no link rendered');
  await act(async () => {
    anchor.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  });
}

const noSave = async () => ({ version: 2 });

describe('navigationStaysOnPage', () => {
  it('is true only for a fragment-only change', () => {
    expect(navigationStaysOnPage({ pathname: '/a', search: { q: 1 } }, { pathname: '/a', search: { q: 1 } })).toBe(true);
    expect(navigationStaysOnPage({ pathname: '/a', search: {} }, { pathname: '/b', search: {} })).toBe(false);
    expect(navigationStaysOnPage({ pathname: '/a', search: {} }, { pathname: '/a', search: { q: 1 } })).toBe(false);
  });
});

describe('RichTextEditor anchorScroll', () => {
  it('navigates to the fragment for a link into the open document', async () => {
    const navigated: string[] = [];
    const opened: unknown[] = [];
    const host = await mount(
      <RichTextEditor
        anchorScroll
        documentId='doc1'
        initialContent={linkDoc('rich-doc:doc1#intro')}
        onNavigate={(href) => {
          navigated.push(href);
          return true;
        }}
        onOpenDocument={(target) => opened.push(target)}
        onSave={noSave}
        readOnly
        resolver={testResolver}
        version={1}
      />
    );
    await clickLink(host);
    expect(navigated).toEqual([`${window.location.pathname}#intro`]);
    expect(opened).toEqual([]);
  });

  it('treats a URL of the open document like its stable link', async () => {
    const navigated: string[] = [];
    const host = await mount(
      <RichTextEditor
        anchorScroll
        documentId='doc1'
        initialContent={linkDoc(`${window.location.origin}/docs/doc1#intro`)}
        onNavigate={(href) => {
          navigated.push(href);
          return true;
        }}
        onSave={noSave}
        readOnly
        resolver={{
          ...testResolver,
          parseDocumentHref: (href) => {
            const url = new URL(href, window.location.origin);
            if (url.origin !== window.location.origin) return null;
            return testResolver.parseDocumentHref!(`${url.pathname}${url.hash}`);
          }
        }}
        version={1}
      />
    );
    await clickLink(host);
    expect(navigated).toEqual([`${window.location.pathname}#intro`]);
  });

  it('opens another document as before', async () => {
    const opened: unknown[] = [];
    const host = await mount(
      <RichTextEditor
        anchorScroll
        documentId='doc1'
        initialContent={linkDoc('rich-doc:doc2#intro')}
        onOpenDocument={(target) => opened.push(target)}
        onSave={noSave}
        readOnly
        resolver={testResolver}
        version={1}
      />
    );
    await clickLink(host);
    expect(opened).toEqual([{ documentId: 'doc2', anchor: 'intro' }]);
  });

  it('keeps the old behaviour when it is off', async () => {
    const opened: unknown[] = [];
    const host = await mount(
      <RichTextEditor
        documentId='doc1'
        initialContent={linkDoc('rich-doc:doc1#intro')}
        onOpenDocument={(target) => opened.push(target)}
        onSave={noSave}
        readOnly
        resolver={testResolver}
        version={1}
      />
    );
    await clickLink(host);
    expect(opened).toEqual([{ documentId: 'doc1', anchor: 'intro' }]);
  });
});
