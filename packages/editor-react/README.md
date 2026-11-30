# @formless63/editor-react

A rich-text editor component: slash menu, toolbar, Markdown source mode, tables, uploads, autosave with conflict
detection, and file previews from [`@formless63/viewers`](https://github.com/formless63/netlibs/tree/main/packages/viewers):
PDF, images, audio, video, 3D models, KiCad, Gerber and drill files, Brother labels, and sandboxed Mermaid
diagrams.

```tsx
import { RichTextEditor } from '@formless63/editor-react';
import '@formless63/editor-react/styles.css';

<RichTextEditor documentId={id} initialContent={content} version={version} onSave={save} resolver={resolver} />
```

Browser only: load it lazily. `mermaid` is an optional peer; without it, Mermaid blocks show their source. The
stylesheet includes the viewers' styles. Tailwind is not required.

See the [API guide](https://github.com/formless63/netlibs/blob/main/docs/editor/api.md) and [limitations](https://github.com/formless63/netlibs/blob/main/docs/editor/limitations.md).
