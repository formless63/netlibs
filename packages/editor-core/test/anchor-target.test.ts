import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'bun:test';

import './test-dom.ts';

import {
  anchorFromHash,
  createEditorExtensions,
  findAnchorPosition,
  handleRichLinkClick,
  handleRichReaderLinkClick,
  importMarkdown,
  markdownHeadingSlug,
  scrollToAnchor,
  slugifyHeading,
  type EditorDocument
} from '../src/index.ts';
import { documentToText, slugifyHeading as modelSlug, textToDocument } from '../src/model.ts';

const editors: Editor[] = [];
afterEach(() => {
  while (editors.length > 0) editors.pop()!.destroy();
});

function makeEditor(content: EditorDocument, onLinkOpen?: (href: string, newTab?: boolean) => boolean): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: createEditorExtensions(onLinkOpen ? { onLinkOpen } : {}),
    content
  });
  editors.push(editor);
  return editor;
}

const heading = (text: string, attrs: Record<string, unknown> = {}) => ({
  type: 'heading',
  attrs: { level: 2, ...attrs },
  content: [{ type: 'text', text }]
});
const paragraph = (text: string, attrs: Record<string, unknown> = {}) => ({
  type: 'paragraph',
  attrs,
  content: [{ type: 'text', text }]
});

const DOCUMENT: EditorDocument = {
  type: 'doc',
  content: [
    heading('Back up & restore'),
    paragraph('one', { blockId: 'blk_one' }),
    heading('Back up & restore'),
    heading('Install', { anchorId: 'setup' }),
    paragraph('two')
  ]
};

function positionOf(editor: Editor, predicate: (index: number) => boolean): number {
  let index = -1;
  let found = -1;
  editor.state.doc.forEach((_node, offset) => {
    index += 1;
    if (found === -1 && predicate(index)) found = offset;
  });
  return found;
}

describe('anchorFromHash', () => {
  it('decodes the fragment and treats an empty one as none', () => {
    expect(anchorFromHash('#caf%C3%A9')).toBe('café');
    expect(anchorFromHash('plain')).toBe('plain');
    expect(anchorFromHash('#')).toBeNull();
    expect(anchorFromHash('')).toBeNull();
    expect(anchorFromHash('#%E0%A4%A')).toBe('%E0%A4%A');
  });
});

describe('heading slugs', () => {
  it('follows GitHub Markdown and the renderer', () => {
    expect(markdownHeadingSlug('Back up & restore')).toBe('back-up--restore');
    expect(markdownHeadingSlug('Café über')).toBe('café-über');
    expect(slugifyHeading('Back up & restore')).toBe('back-up-restore');
    expect(slugifyHeading('2026 plan')).toBe('section-2026-plan');
    expect(modelSlug).toBe(slugifyHeading);
  });
});

describe('findAnchorPosition', () => {
  it('finds block ids, explicit anchors and both slug forms with their repeat suffixes', () => {
    const editor = makeEditor(DOCUMENT);
    const doc = editor.state.doc;
    expect(findAnchorPosition(doc, 'blk_one')).toBe(positionOf(editor, (i) => i === 1));
    expect(findAnchorPosition(doc, 'setup')).toBe(positionOf(editor, (i) => i === 3));
    expect(findAnchorPosition(doc, 'back-up--restore')).toBe(positionOf(editor, (i) => i === 0));
    expect(findAnchorPosition(doc, 'back-up--restore-1')).toBe(positionOf(editor, (i) => i === 2));
    expect(findAnchorPosition(doc, 'back-up-restore')).toBe(positionOf(editor, (i) => i === 0));
    expect(findAnchorPosition(doc, 'back-up-restore-2')).toBe(positionOf(editor, (i) => i === 2));
    expect(findAnchorPosition(doc, 'missing')).toBeNull();
  });

  it('prefers an exact id over an earlier slug', () => {
    const editor = makeEditor({
      type: 'doc',
      content: [heading('Target'), paragraph('x', { blockId: 'target' })]
    });
    expect(findAnchorPosition(editor.state.doc, 'target')).toBe(positionOf(editor, (i) => i === 1));
  });
});

describe('scrollToAnchor', () => {
  it('scrolls the laid-out element and reports a missing target', () => {
    const editor = makeEditor(DOCUMENT);
    const scrolled: Element[] = [];
    const original = window.HTMLElement.prototype.scrollIntoView;
    const rects = window.HTMLElement.prototype.getClientRects;
    window.HTMLElement.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    window.HTMLElement.prototype.getClientRects = function () {
      return [{}] as unknown as DOMRectList;
    };
    try {
      expect(scrollToAnchor(editor.view, 'setup')).toBe(true);
      expect(scrolled[0]?.textContent).toBe('Install');
      expect(scrollToAnchor(editor.view, 'missing')).toBe(false);
    } finally {
      window.HTMLElement.prototype.scrollIntoView = original;
      window.HTMLElement.prototype.getClientRects = rects;
    }
  });
});

describe('link clicks', () => {
  const linked: EditorDocument = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'go', marks: [{ type: 'link', attrs: { href: 'rich-doc:abc#x' } }] }]
      }
    ]
  };

  it('asks for a new tab on Ctrl/Cmd-click', () => {
    const calls: Array<[string, boolean | undefined]> = [];
    const editor = makeEditor(linked, (href, newTab) => {
      calls.push([href, newTab]);
      return true;
    });
    const anchor = editor.view.dom.querySelector('a')!;
    const event = new window.MouseEvent('click', { button: 0, metaKey: true });
    Object.defineProperty(event, 'target', { value: anchor });
    expect(handleRichLinkClick(editor.view, 2, event, (href, newTab) => {
      calls.push([href, newTab]);
      return true;
    })).toBe(true);
    expect(calls.at(-1)).toEqual(['rich-doc:abc#x', true]);
  });

  it('opens plain clicks in a read-only editor and leaves modified ones to the browser', () => {
    const opened: string[] = [];
    const open = (href: string) => {
      opened.push(href);
      return true;
    };
    const editor = makeEditor(linked, open);
    editor.setEditable(false);
    const anchor = editor.view.dom.querySelector('a')!;
    const plain = new window.MouseEvent('click', { button: 0, cancelable: true });
    Object.defineProperty(plain, 'target', { value: anchor });
    expect(handleRichReaderLinkClick(editor.view, plain, open)).toBe(true);
    expect(plain.defaultPrevented).toBe(true);
    expect(opened).toEqual(['rich-doc:abc#x']);

    const modified = new window.MouseEvent('click', { button: 0, ctrlKey: true, cancelable: true });
    Object.defineProperty(modified, 'target', { value: anchor });
    expect(handleRichReaderLinkClick(editor.view, modified, open)).toBe(false);

    editor.setEditable(true);
    expect(handleRichReaderLinkClick(editor.view, plain, open)).toBe(false);
  });
});

describe('importMarkdown schemeAliases', () => {
  it('rewrites link and image destinations, never text or code', () => {
    const markdown = [
      '[Doc](old-doc:abc#intro) and `old-doc:literal`',
      '',
      '[Task: Ship](old-task:t1)',
      '',
      'old-doc:plain-text',
      '',
      '```',
      '[x](old-doc:in-code)',
      '```'
    ].join('\n');
    const { document, canCommit } = importMarkdown(markdown, {
      schemeAliases: { 'old-doc:': 'rich-doc:', 'old-task:': 'rich-task:' },
      referenceManifest: { tasks: [{ taskId: 't1', fallbackTitle: 'Ship' }] }
    });
    expect(canCommit).toBe(true);
    const json = JSON.stringify(document);
    expect(json).toContain('"href":"rich-doc:abc#intro"');
    expect(json).toContain('"taskId":"t1"');
    expect(json).toContain('old-doc:literal');
    expect(json).toContain('old-doc:plain-text');
    expect(json).toContain('[x](old-doc:in-code)');
    expect(json).not.toContain('"href":"old-');
  });

  it('refuses the unaliased scheme as before', () => {
    const { canCommit } = importMarkdown('[Doc](old-doc:abc)');
    expect(canCommit).toBe(false);
  });
});

describe('model entry', () => {
  it('carries the dependency-free text dialect', () => {
    expect(documentToText(textToDocument('**hi**'))).toBe('**hi**');
  });
});
