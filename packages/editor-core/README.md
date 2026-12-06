# @formless63/editor-core

A rich-text document model built on Tiptap JSON: schema, validation, Markdown, programmatic edits and versioned
storage. No React.

```ts
import { applyDocumentOperations, importMarkdown, serializeMarkdown, validateEditorDocument } from '@formless63/editor-core';

const { document, findings, canCommit } = importMarkdown('# Plan\n\n- [ ] First step');
const next = applyDocumentOperations(document, [{ op: 'replaceText', find: 'First', replace: 'Next' }]);
validateEditorDocument(next).success; // true
serializeMarkdown(next);
```

Documents hold stable ids, never URLs; a host supplies an `EditorResolver` to turn ids into links.
`@formless63/editor-core/model` is the part that loads no Tiptap or ProseMirror.

See the [API guide](https://github.com/formless63/netlibs/blob/main/docs/editor/api.md).

## Text dialect

`textToDocument` and `documentToText` (also in `/model`, with no dependencies) read and write a small Markdown
dialect for text written by programs. Every newline is a line break. Besides paragraphs, headings, lists, task
lists, fenced code, tables, quotes, rules and inline marks, it holds:

| Text | Node |
| --- | --- |
| `> [!NOTE] Title` followed by quoted lines (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`, any case) | `callout`; the quoted lines are its blocks |
| `![alt](rich-resource:<id>)` or `![alt](rich-resource:<id> "caption")` alone on a line | `image`; the caption is `description` |
| `[Resource: Title](rich-resource:<id>)` alone on a line | `resourceCard` (`kind: "file"`, `selector: "latest-approved"`) |
| `[Task: Title](rich-task:<id>)` alone on a line | `taskReference` |

These follow the forms `serializeMarkdown` writes. An image inside other text, an empty alt text, or an
unknown alert kind stays text.

```ts
const options = { schemeAliases: { 'upload:': 'rich-resource:' }, blockLines: [embedCodec] };
const document = textToDocument('![panel](upload:u1 "Last 24 h")', options);
documentToText(document, { schemeOutput: { 'rich-resource:': 'upload:' }, blockLines: [embedCodec] });
// '![panel](upload:u1 "Last 24 h")'
```

- `schemeAliases` accepts other scheme names in image and card lines; `schemeOutput` writes them back. Pass
  the writer the inverse of the reader's aliases.
- `blockLines` is a list of `{ parse(line), render(node) }` codecs for your own one-line blocks. `parse` is
  asked before the built-in lines, and only about lines that start with ASCII punctuation other than `\`;
  `render` is asked before the built-in rendering and returns one line or null.

Round trips: `documentToText(textToDocument(text))` returns canonical text unchanged, and a document made of
these nodes reads back equal (block ids aside). A paragraph line that only looks like an image, card or codec
line, or a quote whose first line looks like an alert, is written with a leading backslash and stays text.
Callout colors, image widths and alignment, math, emoji and chips do not survive.
