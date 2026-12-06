# API

## Documents

A document is Tiptap JSON: `{ type: 'doc', content: [...] }`. It stores stable ids, never URLs:
`rich-doc:<id>#<anchor>`, `rich-resource:<id>`, `rich-task:<id>`.

```ts
import { openDocument, validateEditorDocument, createVersionedDocument } from '@formless63/editor-core';

const doc = openDocument(stored);            // bare doc or versioned envelope; upgrades old schemas
const { success, findings } = validateEditorDocument(doc);
const envelope = createVersionedDocument(doc); // { format, schemaVersion, document }
```

Documents from an application that used other scheme names can be converted first, and back:

```ts
const doc = openDocument(rewriteReferenceSchemes(stored, { 'old-doc:': 'rich-doc:' }));
```

`openDocument` throws `UnsupportedSchemaVersionError` for content newer than this build.
`prepareContent(unknown)` does everything a write needs: size bounds, upgrade, grammar check.

## Host adapter: `EditorResolver`

The one seam between stored ids and your application. Synchronous: preload with
`collectDocumentReferences(doc)` (`resourceIds`, `documentIds`, `taskIds`, `hasChildrenIndex`).

```ts
const resolver: EditorResolver = {
  documentHref: ({ documentId, anchor }) => `/docs/${documentId}${anchor ? `#${anchor}` : ''}`,
  parseDocumentHref: (href) => /* inverse, so pasted app URLs become stable links */ null,
  resourceHref: (id, purpose /* content | download | preview */) => urls.get(id) ?? null,
  taskHref: (id) => `/tasks/${id}`,
  resourceKindLabel: (kind) => null
};
```

Return `null` for anything the viewer may not see. The renderer then shows text or alt text, never a
broken link. Authorization belongs in the code that fills the resolver and serves the media.

## Rendering

```tsx
import { RenderDocument, getTableOfContents } from '@formless63/editor-renderer';
import { renderDocumentToHtml } from '@formless63/editor-renderer/html';
import '@formless63/editor-renderer/styles.css';
import 'katex/dist/katex.min.css'; // only if documents use math

<RenderDocument document={doc} resolver={resolver} headingOffset={1} />
```

Props: `childrenIndexRows`, `resourceSizes`, `autoHeadingIds`, `blockAnchors`, `externalLinkRel`,
`className`, and `components`, which replaces node types:

```tsx
<RenderDocument components={{ resourceCard: MyPdfCard, codeBlock: MyMermaidOrCode }} ... />
```

It accepts unvalidated content: every URL is checked on output, unknown nodes degrade to their children,
and comment anchors are never emitted.

## Editing

```tsx
import { RichTextEditor } from '@formless63/editor-react';
import '@formless63/editor-react/styles.css'; // includes the renderer's styles

<RichTextEditor
  documentId={id}
  initialContent={content}
  version={version}
  resolver={resolver}
  onSave={({ content, expectedVersion }) => api.save(...)} // resolves { version }
  onUpload={(file) => api.upload(file)}                    // resolves { id, name, mimeType }
/>
```

- **Conflicts:** reject `onSave` with `code: 'VERSION_CONFLICT'` or `status: 409`. Local edits are kept
  and autosave stops.
- **Navigation:** `onUnsavedChange` reports unsaved state to your router; `ref` exposes `save()`,
  `hasUnsavedChanges()`, `getContent()`, `focus()` and `getEditor()`.
- **Optional:** `documents`, `resources`, `tasks` (pickers), `childDocuments`, `onCreateComment`,
  `onOpenDocument`, `onNavigate`, `readOnly`, `extensions` (view-only Tiptap extensions).
- **Block and heading links:** `anchorScroll` scrolls to the block or heading the URL fragment
  names (see below).
- **Previews:** a file card whose name has a viewer (`richViewerKindForFilename`: images, PDF, audio,
  video, STL/OBJ/PLY/OFF/3MF, GLB/glTF, `.kicad_pcb`/`.kicad_sch`, Gerber and drill layers, `.lbx`) can show
  a preview, rendered by `@formless63/viewers` when it nears the viewport. Files over 50 MB wait for a click
  (`previewSizeGuardBytes`). `viewerAdapter` sets how they are read (an authenticated `fetch`, a hard
  `maxBytes`, open and download links) and `viewerRegistry` replaces the viewers, for example to force
  pdf.js over the browser's PDF viewer. PDFs need no setup: `@formless63/viewer-pdf` bundles pdf.js and its
  worker; for its fonts and CMaps run `bunx viewer-pdf-assets public/pdfjs` and call
  `configurePdf({ assetBaseUrl: '/pdfjs/' })` from that package. `RichResourceViewer` is the same preview
  outside the editor. Mermaid works when `mermaid` is installed.
- **Deprecated:** `configurePdfPreview`, `getPdfPreviewConfig` and `loadRichPdfjs` no longer affect
  previews (a host's pdf.js worker is not forwarded: pdf.js refuses a worker of another version), and
  `loadRichPdfjs` needs the `load` option because the editor no longer imports `pdfjs-dist`.
  `RichPdfViewer` is `RichResourceViewer` with `kind='pdf'`. `RICH_MERMAID_CONFIG` and
  `buildRichMermaidSandboxDocument` are `@formless63/viewer-markdown/mermaid`'s `SANDBOXED_MERMAID_CONFIG`
  and `buildMermaidSandboxDocument`. `parseRichStl` is no longer used by any preview.
- **Theme:** every color reads a shadcn-style variable when present (`--primary`, …) and can be overridden
  with `--rich-*`. Dark defaults apply under `.dark` or `[data-theme='dark']`.

The editor never loads content it cannot represent; it shows an error instead of overwriting it.

## Links to blocks and headings

A link's anchor is a block id, a heading's `{#anchor}`, its Markdown slug (`## Back up & restore` is
`#back-up--restore`, repeats `-1`, `-2`…) or the id `RenderDocument` gives it (`slugifyHeading`).
Block ids are never in the DOM, so a router's hash scrolling cannot find them. With `anchorScroll`,
the editor finds the target in its own state on mount, on Back and Forward, and on a typed fragment,
and holds it in place while images above it load. A link to an anchor in the open document navigates
to `#anchor` (through `onNavigate`) instead of opening the document again; Ctrl/Cmd-click opens a new
tab. To follow a router, pass options:

```tsx
import { navigationStaysOnPage } from '@formless63/editor-core/model';

<RichTextEditor
  anchorScroll={{
    getHash: () => router.latestLocation.hash,
    entryKey: () => router.latestLocation.state.__TSR_key ?? router.latestLocation.href,
    subscribe: (onNavigated) =>
      router.subscribe('onRendered', ({ toLocation }) => onNavigated(toLocation.hash))
  }}
  ...
/>
// and in useBlocker: shouldBlockFn: ({ current, next }) => unsaved && !navigationStaysOnPage(current, next)
```

For other Tiptap editors, `useAnchorScroll(editor, options)` and `holdAnchorTarget(editor, anchor)`
(editor-react) and `findAnchorPosition`, `scrollToAnchor` and `anchorFromHash` (editor-core) are the
pieces. Targets get `scroll-margin-top: var(--rich-anchor-offset, 5rem)`.

## Markdown

```ts
const { document, findings, canCommit } = importMarkdown(markdown, { referenceManifest });
const markdown = serializeMarkdown(document);
```

Import never throws. `canCommit: false` means something would be lost or unsafe; `findings` says what.
`schemeAliases: { 'old-doc:': 'rich-doc:' }` accepts link and image destinations written with another
scheme name and stores the canonical one; text and code are left alone. `RichTextEditor` takes the same
map as `markdownSchemeAliases` for its source mode.
`detectRichMarkdownFidelityFlags(doc)` lists what Markdown cannot hold before you convert.
`textToDocument` / `documentToText` are a smaller, dependency-free dialect in which every newline is a
line break: convenient for short generated notes. They also read and write callouts (GitHub alerts), image,
resource-card and task lines, take `schemeAliases` / `schemeOutput` and application-defined `blockLines`
codecs; the editor-core README lists the forms. They are also exported from `/model`, so a server can use
them without loading Tiptap.

## Programmatic edits

Plain functions over JSON, for CLIs, jobs and agents.

```ts
import { applyDocumentOperations, ensureBlockIds, listBlocks } from '@formless63/editor-core';

const doc = ensureBlockIds(openDocument(stored));
listBlocks(doc);          // [{ blockId, type, depth, text, attrs }]
getDocumentOutline(doc);  // headings

const next = applyDocumentOperations(doc, [
  { op: 'replaceSection', headingId, markdown: 'New body' },
  { op: 'insert', position: { after: blockId }, markdown: '- [ ] Follow up' },
  { op: 'replaceText', find: 'teh', replace: 'the' }, // fails unless exactly one match
  { op: 'move', blockId, position: { at: 'end' } },
  { op: 'setAttrs', blockId, attrs: { checked: true } },
  { op: 'delete', blockId }
]);
```

All-or-nothing: a `DocumentOperationError` (with `operationIndex`) leaves the input untouched, and the
result is always a valid document.

## Versioned storage

```ts
const service = createDocumentService({ store, contentPolicy });
await service.save({ id, expectedVersion, content, actorId });
await service.applyOperations({ id, expectedVersion, operations, actorId });
await service.restore({ id, revisionId, expectedVersion, actorId });
await service.listRevisions(id, { limit: 20 });
```

Implement `DocumentStore` over your database. `insert` and `update` must write the record and its
revision in one transaction, and `update` must be a compare-and-set:

```sql
update documents set ... , version = $expected + 1 where id = $id and version = $expected
```

Return `false` when no row matched. `MemoryDocumentStore` is the reference implementation.
