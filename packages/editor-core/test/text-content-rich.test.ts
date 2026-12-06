import { describe, expect, it } from 'bun:test';
import {
  documentToText,
  textToDocument,
  type DocumentToTextOptions,
  type TextBlockLineCodec,
  type TextToDocumentOptions,
} from '../src/text-content.ts';
import { validateEditorDocument } from '../src/validation.ts';
import type { JsonValue } from '../src/json.ts';

type Json = { [key: string]: JsonValue };

const UPLOAD_READ: TextToDocumentOptions = { schemeAliases: { 'upload:': 'rich-resource:' } };
const UPLOAD_WRITE: DocumentToTextOptions = { schemeOutput: { 'rich-resource:': 'upload:' } };

const text = (value: string, ...marks: Json[]): Json =>
  marks.length > 0 ? { type: 'text', text: value, marks } : { type: 'text', text: value };
const p = (...content: Json[]): Json => (content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph' });
const doc = (...content: Json[]): Json => ({ type: 'doc', content });
const callout = (kind: string, title: string | null, ...content: Json[]): Json => ({
  type: 'callout',
  attrs: { kind, title, color: null },
  content,
});
const image = (resourceId: string, alt: string, description: string | null = null): Json => ({
  type: 'image',
  attrs: { resourceId, src: `rich-resource:${resourceId}`, alt, title: alt, description },
});
const resourceCard = (resourceId: string, title: string): Json => ({
  type: 'resourceCard',
  attrs: { resourceId, title, kind: 'file', selector: 'latest-approved' },
});
const taskReference = (taskId: string, fallbackTitle: string): Json => ({
  type: 'taskReference',
  attrs: { taskId, fallbackTitle },
});

function expectValid(document: unknown): void {
  const result = validateEditorDocument(document);
  expect(result.findings).toEqual([]);
  expect(result.success).toBe(true);
}

/** Text round-trip: canonical text survives text → document → text, and the document is valid. */
function expectTextRoundTrip(
  input: string,
  read: TextToDocumentOptions = {},
  write: DocumentToTextOptions = {},
): Json {
  const document = textToDocument(input, read) as Json;
  expect(documentToText(document, write)).toBe(input);
  expectValid(document);
  return document;
}

function withoutBlockIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBlockIds);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'blockId') continue;
    const stripped = withoutBlockIds(child);
    // A paragraph whose only attr was its id has no attrs once the id is gone.
    if (key === 'attrs' && stripped !== null && typeof stripped === 'object' && Object.keys(stripped).length === 0) continue;
    out[key] = stripped;
  }
  return out;
}

/** Content round-trip: a dialect document survives document → text → document, ignoring blockIds. */
function expectContentRoundTrip(
  document: Json,
  read: TextToDocumentOptions = {},
  write: DocumentToTextOptions = {},
): string {
  expectValid(document);
  const output = documentToText(document, write);
  const reparsed = textToDocument(output, read);
  expect(withoutBlockIds(reparsed)).toEqual(withoutBlockIds(document));
  expectValid(reparsed);
  return output;
}

describe('callouts', () => {
  it('parses GitHub alerts of every kind, case-insensitively', () => {
    for (const kind of ['note', 'tip', 'important', 'warning', 'caution']) {
      expect(textToDocument(`> [!${kind.toUpperCase()}]\n> Body`)).toEqual(
        doc(callout(kind, null, p(text('Body')))) as never,
      );
    }
    expect(textToDocument('> [!Tip] Read first\n> Body')).toEqual(
      doc(callout('tip', 'Read first', p(text('Body')))) as never,
    );
  });

  it('parses the quoted body as blocks and gives an empty body one empty paragraph', () => {
    expect(textToDocument('> [!WARNING] Risk\n> First **line**\n> second\n>\n> - a\n> - b')).toEqual(
      doc(
        callout(
          'warning',
          'Risk',
          p(text('First '), text('line', { type: 'bold' }), { type: 'hardBreak' }, text('second')),
          { type: 'bulletList', content: [{ type: 'listItem', content: [p(text('a'))] }, { type: 'listItem', content: [p(text('b'))] }] },
        ),
      ) as never,
    );
    expect(textToDocument('> [!NOTE]')).toEqual(doc(callout('note', null, p())) as never);
  });

  it('round-trips canonical callout text', () => {
    expectTextRoundTrip('> [!NOTE]\n> Body');
    expectTextRoundTrip('> [!TIP] Recommendation\n> Take option A.\n> It is cheaper.');
    expectTextRoundTrip('> [!CAUTION] Empty');
    expectTextRoundTrip('> [!IMPORTANT]\n> # Heading\n>\n> 1. one\n> 2. two\n>\n> ```sh\n> echo hi\n> ```');
    expectTextRoundTrip('> [!WARNING] Title with [brackets], a \\ backslash and \\\\* an escaped one\n> Body');
    expectTextRoundTrip('Before\n\n> [!NOTE] Nested\n> > [!TIP] Inner\n> > text\n\nAfter');
  });

  it('writes the kind upper-case and drops a color', () => {
    const colored = doc({
      type: 'callout',
      attrs: { kind: 'tip', title: 'Colored', color: 'purple' },
      content: [p(text('x'))],
    });
    expect(documentToText(colored)).toBe('> [!TIP] Colored\n> x');
    expect(textToDocument('> [!tip] Colored\n> x')).toEqual(doc(callout('tip', 'Colored', p(text('x')))) as never);
  });

  it('round-trips callout documents', () => {
    expectContentRoundTrip(doc(callout('note', null, p(text('Body')))));
    expectContentRoundTrip(doc(callout('caution', 'Careful', p())));
    expectContentRoundTrip(
      doc(
        callout('tip', 'Recommendation', p(text('A '), text('b', { type: 'italic' })), image('r1', 'Panel', 'Disk latency')),
        callout('warning', 'a\\*b', { type: 'blockquote', content: [p(text('[!NOTE] literal'))] }),
      ),
    );
  });

  it('keeps unknown kinds and malformed headers as plain quotes', () => {
    expect(textToDocument('> [!FOO] x')).toEqual(
      doc({ type: 'blockquote', content: [p(text('[!FOO] x'))] }) as never,
    );
    expect(textToDocument('> [!NOTE]x')).toEqual(doc({ type: 'blockquote', content: [p(text('[!NOTE]x'))] }) as never);
    expect(textToDocument('> text\n> [!NOTE]')).toEqual(
      doc({ type: 'blockquote', content: [p(text('text'), { type: 'hardBreak' }, text('[!NOTE]'))] }) as never,
    );
  });

  it('escapes a quote whose first line only looks like an alert', () => {
    const quote = doc({ type: 'blockquote', content: [p(text('[!NOTE] not a callout'))] });
    const output = expectContentRoundTrip(quote);
    expect(output).toBe('> \\[!NOTE] not a callout');
    expectTextRoundTrip('> \\[!NOTE] not a callout');
  });
});

describe('image lines', () => {
  it('parses a line that is only an image', () => {
    expect(textToDocument('![Panel](rich-resource:r1)')).toEqual(doc(image('r1', 'Panel')) as never);
    expect(textToDocument('  ![Panel](rich-resource:r1 "Disk latency, last 24 h")  ')).toEqual(
      doc(image('r1', 'Panel', 'Disk latency, last 24 h')) as never,
    );
  });

  it('round-trips canonical image text', () => {
    expectTextRoundTrip('![Panel](rich-resource:r1)');
    expectTextRoundTrip('![Panel](rich-resource:r1 "Disk latency")');
    expectTextRoundTrip('![a \\[b\\] c](rich-resource:r-2 "say \\"hi\\" \\ ok \\\\\\" end")');
    expectTextRoundTrip('Look:\n\n![Panel](rich-resource:r1)\n\nAfter');
    expectTextRoundTrip('- item\n\n  ![Panel](rich-resource:r1)');
  });

  it('round-trips image documents, ignoring blockIds', () => {
    expectContentRoundTrip(doc(image('r1', 'Panel')));
    expectContentRoundTrip(doc(image('r1', 'a [b] "c" \\ d', 'caption "quoted" \\ and ]')));
  });

  it('round-trips documents with blockIds, ignoring the ids', () => {
    const id = (node: Json, blockId: string): Json => ({ ...node, attrs: { ...((node.attrs as Json | undefined) ?? {}), blockId } });
    expectContentRoundTrip(
      doc(
        id(callout('note', 'Title', id(p(text('Body')), 'b_0123456789ABCDEF')), 'b_0123456789ABCDEG'),
        image('r1', 'Panel', 'Caption'),
        id(resourceCard('r2', 'Runbook'), 'b_0123456789ABCDEH'),
        id(taskReference('t1', 'Next'), 'b_0123456789ABCDEJ'),
      ),
    );
  });

  it('ends a paragraph at an image line', () => {
    expect(textToDocument('Look:\n![Panel](rich-resource:r1)\nafter')).toEqual(
      doc(p(text('Look:')), image('r1', 'Panel'), p(text('after'))) as never,
    );
  });

  it('leaves images inside text, other schemes and invalid alt text as literal text', () => {
    expect(textToDocument('see ![Panel](rich-resource:r1)')).toEqual(doc(p(text('see ![Panel](rich-resource:r1)'))) as never);
    expect(textToDocument('![x](https://example.com/a.png)')).toEqual(
      doc(p(text('!'), text('x', { type: 'link', attrs: { href: 'https://example.com/a.png' } }))) as never,
    );
    expect(textToDocument('![](rich-resource:r1)')).toEqual(doc(p(text('![](rich-resource:r1)'))) as never);
    expect(textToDocument('![123e4567-e89b-42d3-a456-426614174000](rich-resource:r1)')).toEqual(
      doc(p(text('![123e4567-e89b-42d3-a456-426614174000](rich-resource:r1)'))) as never,
    );
    expect(textToDocument('![x](rich-resource:)')).toEqual(doc(p(text('![x](rich-resource:)'))) as never);
    expect(textToDocument('![x](rich-resource:r1 "open')).toEqual(doc(p(text('![x](rich-resource:r1 "open'))) as never);
  });

  it('drops width and alignment, which the dialect does not hold', () => {
    const wide = doc({
      type: 'image',
      attrs: { resourceId: 'r1', src: 'rich-resource:r1', alt: 'Panel', title: 'Panel', description: null, width: 640, align: 'center' },
    });
    expect(documentToText(wide)).toBe('![Panel](rich-resource:r1)');
  });

  it('falls back to readable text for an image the dialect cannot hold', () => {
    const odd = doc({ type: 'image', attrs: { resourceId: 'has space', alt: 'Panel', title: 'Panel' } });
    expect(documentToText(odd)).toBe('Panel');
  });
});

describe('card lines', () => {
  it('parses resource cards and task references', () => {
    expect(textToDocument('[Resource: Runbook](rich-resource:r1)\n[Task: Fix the disk](rich-task:t1)')).toEqual(
      doc(resourceCard('r1', 'Runbook'), taskReference('t1', 'Fix the disk')) as never,
    );
  });

  it('round-trips card text and documents', () => {
    expectTextRoundTrip('[Resource: Runbook](rich-resource:r1)');
    expectTextRoundTrip('[Task: Fix \\[urgent\\] disk](rich-task:t1)');
    expectTextRoundTrip('Intro\n\n[Resource: Runbook](rich-resource:r1)\n\n[Task: Next](rich-task:t1)');
    expectContentRoundTrip(doc(resourceCard('r1', 'Run [book]'), taskReference('t-1', 'Fix \\ it')));
  });

  it('leaves other labels and schemes alone', () => {
    expect(textToDocument('[Task: x](https://example.com/t)')).toEqual(
      doc(p(text('Task: x', { type: 'link', attrs: { href: 'https://example.com/t' } }))) as never,
    );
    expect(textToDocument('[Task: x](rich-resource:r1)')).toEqual(doc(p(text('[Task: x](rich-resource:r1)'))) as never);
    expect(textToDocument('[Doc: x](rich-resource:r1)')).toEqual(doc(p(text('[Doc: x](rich-resource:r1)'))) as never);
    expect(textToDocument('[Resource: ](rich-resource:r1)')).toEqual(doc(p(text('[Resource: ](rich-resource:r1)'))) as never);
  });
});

describe('scheme aliases', () => {
  it('accepts an alias scheme and writes it back', () => {
    const input = '![panel.png](upload:u1 "Disk latency")\n\n[Resource: report.pdf](upload:u2)';
    const document = expectTextRoundTrip(input, UPLOAD_READ, UPLOAD_WRITE);
    expect(document).toEqual(doc(image('u1', 'panel.png', 'Disk latency'), resourceCard('u2', 'report.pdf')));
    expect(documentToText(document)).toBe(
      '![panel.png](rich-resource:u1 "Disk latency")\n\n[Resource: report.pdf](rich-resource:u2)',
    );
    expectContentRoundTrip(document, UPLOAD_READ, UPLOAD_WRITE);
  });

  it('still accepts the canonical scheme, and ignores the alias without the option', () => {
    expect(textToDocument('![a](rich-resource:r1)', UPLOAD_READ)).toEqual(doc(image('r1', 'a')) as never);
    expect(textToDocument('![a](upload:u1)')).toEqual(doc(p(text('![a](upload:u1)'))) as never);
  });

  it('applies aliases only to image and card lines', () => {
    expect(textToDocument('see ![a](upload:u1) and `upload:u1`', UPLOAD_READ)).toEqual(
      doc(p(text('see ![a](upload:u1) and '), text('upload:u1', { type: 'code' }))) as never,
    );
  });
});

/** A sample application codec: `::embed[https://...]` as a link-only paragraph titled `embed`. */
const embedCodec: TextBlockLineCodec = {
  parse(line) {
    const match = /^::embed\[(https:\/\/[^\s\]]+)\]$/.exec(line);
    if (!match) return null;
    return { type: 'paragraph', content: [text(match[1]!, { type: 'link', attrs: { href: match[1]!, title: 'embed' } })] };
  },
  render(node) {
    if (node.type !== 'paragraph' || !Array.isArray(node.content) || node.content.length !== 1) return null;
    const child = node.content[0] as Json;
    const mark = (child.marks as Json[] | undefined)?.[0];
    const attrs = mark?.attrs as Json | undefined;
    if ((child.marks as Json[] | undefined)?.length !== 1 || mark?.type !== 'link' || attrs?.title !== 'embed') return null;
    return child.text === attrs.href ? `::embed[${String(attrs.href)}]` : null;
  },
};

/** A codec that claims task references with short ids, leaving the rest to the built-in line. */
const shortTaskCodec: TextBlockLineCodec = {
  parse(line) {
    const match = /^::task\[([a-z]+-[a-z0-9]+)\]$/.exec(line);
    return match ? taskReference(match[1]!, 'Title at write time') : null;
  },
  render(node) {
    const attrs = node.attrs as Json | undefined;
    return node.type === 'taskReference' && typeof attrs?.taskId === 'string' && /^[a-z]+-[a-z0-9]+$/.test(attrs.taskId)
      ? `::task[${attrs.taskId}]`
      : null;
  },
};

describe('block-line codecs', () => {
  const options = { blockLines: [embedCodec, shortTaskCodec] };
  const embed = p(text('https://example.com/d/abc', { type: 'link', attrs: { href: 'https://example.com/d/abc', title: 'embed' } }));

  it('parses codec lines before paragraphs and renders them back exactly', () => {
    const input = 'Context:\n::embed[https://example.com/d/abc]\n\n::task[w-k3x]';
    const document = textToDocument(input, options);
    expect(document).toEqual(doc(p(text('Context:')), embed, taskReference('w-k3x', 'Title at write time')) as never);
    expect(documentToText(document, options)).toBe('Context:\n\n::embed[https://example.com/d/abc]\n\n::task[w-k3x]');
    expectTextRoundTrip('::embed[https://example.com/d/abc]\n\n::task[w-k3x]', options, options);
    expectContentRoundTrip(doc(embed, taskReference('w-k3x', 'Title at write time')), options, options);
  });

  it('leaves a node to the built-in rendering when render returns null', () => {
    const uuidTask = taskReference('123e4567-e89b-42d3-a456-426614174000', 'From the editor');
    expect(documentToText(doc(uuidTask), options)).toBe(
      '[Task: From the editor](rich-task:123e4567-e89b-42d3-a456-426614174000)',
    );
    expectContentRoundTrip(doc(uuidTask), options, options);
  });

  it('ignores a multi-line or empty render result', () => {
    const bad: TextBlockLineCodec = { parse: () => null, render: (node) => (node.type === 'paragraph' ? 'a\nb' : '') };
    expect(documentToText(doc(p(text('x'))), { blockLines: [bad] })).toBe('x');
  });

  it('is only asked about lines that start with ASCII punctuation', () => {
    const seen: string[] = [];
    const spy: TextBlockLineCodec = {
      parse(line) {
        seen.push(line);
        return null;
      },
      render: () => null,
    };
    textToDocument('plain words\n::x\n\\::y\n  @z  ', { blockLines: [spy] });
    expect(seen).toEqual(['::x', '@z']);
  });

  it('escapes paragraph text that would read back as a codec line', () => {
    const literal = doc(p(text('::embed[https://example.com/x]')));
    const output = expectContentRoundTrip(literal, options, options);
    expect(output).toBe('\\::embed[https://example.com/x]');
    // Without the codec the same text needs no escape.
    expect(documentToText(literal)).toBe('::embed[https://example.com/x]');
  });
});

describe('escaping', () => {
  it('keeps paragraph lines that only look like new constructs as text', () => {
    const lookalikes = doc(
      p(text('![x](rich-resource:y)')),
      p(text('[Resource: T](rich-resource:r1)'), { type: 'hardBreak' }, text('[Task: T](rich-task:t1)')),
      p(text('intro'), { type: 'hardBreak' }, text('![Panel](rich-resource:r1 "c")')),
    );
    const output = expectContentRoundTrip(lookalikes);
    expect(output).toBe(
      '\\![x](rich-resource:y)\n\n\\[Resource: T](rich-resource:r1)\n\\[Task: T](rich-task:t1)\n\nintro\n\\![Panel](rich-resource:r1 "c")',
    );
  });

  it('escapes alias lookalikes when writing with schemeOutput', () => {
    const literal = doc(p(text('![x](upload:y)')));
    const output = expectContentRoundTrip(literal, UPLOAD_READ, UPLOAD_WRITE);
    expect(output).toBe('\\![x](upload:y)');
    expectTextRoundTrip('\\![x](upload:y)', UPLOAD_READ, UPLOAD_WRITE);
  });

  it('reads escaped lines as text', () => {
    expect(textToDocument('\\![x](upload:y)', UPLOAD_READ)).toEqual(doc(p(text('![x](upload:y)'))) as never);
    expect(textToDocument('\\[Task: T](rich-task:t1)')).toEqual(doc(p(text('[Task: T](rich-task:t1)'))) as never);
  });
});

describe('a mixed body', () => {
  it('round-trips every construct together and validates', () => {
    const input = [
      '## Ask',
      '',
      'Pick one?',
      '',
      '## Context',
      '',
      '- Disk latency doubled.',
      '- See w-k3x.',
      '',
      '> [!TIP] Recommendation',
      '> Option A is cheaper.',
      '',
      '> [!WARNING]',
      '> Risk of downtime.',
      '',
      '![panel.png](upload:u1 "Disk latency, last 24 h")',
      '',
      '[Resource: report.pdf](upload:u2)',
      '',
      '[Task: Replace the disk](rich-task:t1)',
      '',
      '::embed[https://example.com/d/abc]',
      '',
      '| a | b |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');
    const read = { ...UPLOAD_READ, blockLines: [embedCodec] };
    const write = { ...UPLOAD_WRITE, blockLines: [embedCodec] };
    const document = expectTextRoundTrip(input, read, write);
    expectContentRoundTrip(document, read, write);
  });
});

describe('attribute fuzz', () => {
  // Deterministic: a small linear congruential generator.
  let seed = 42;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const alphabet = ['a', 'b', ' ', '[', ']', '\\', '"', '*', '_', '!', '(', ')', ':', '`', '#', '>', '-'];
  const field = () => {
    const length = 1 + Math.floor(next() * 10);
    let value = '';
    for (let index = 0; index < length; index += 1) value += alphabet[Math.floor(next() * alphabet.length)];
    // Display titles must not be blank, and the parser trims a callout title.
    return `x${value}y`;
  };

  it('round-trips images, cards and callouts with arbitrary punctuation in their fields', () => {
    for (let round = 0; round < 300; round += 1) {
      const document = doc(
        image(`r${round}`, field(), next() < 0.3 ? null : field()),
        resourceCard(`r-${round}`, field()),
        taskReference(`t.${round}`, field()),
        callout('important', next() < 0.3 ? null : field(), p(text('body'))),
      );
      expectContentRoundTrip(document);
      expectContentRoundTrip(document, UPLOAD_READ, UPLOAD_WRITE);
      const output = documentToText(document);
      expect(documentToText(textToDocument(output))).toBe(output);
    }
  });
});
