/*
 * Deprecated. Previews no longer use this. PDFs render through `@formless63/viewer-pdf`, which
 * bundles its own pdf.js and worker: the browser's viewer where there is one, pdf.js elsewhere.
 * Configure it with `configurePdf({ assetBaseUrl, workerSrc, createWorker })` from that package.
 * `configurePdfPreview` still records its argument (`getPdfPreviewConfig`) and `loadRichPdfjs`
 * still loads the host's pdf.js through `load`, but neither affects a preview. The editor no
 * longer imports `pdfjs-dist` itself, so `loadRichPdfjs` rejects without `load`. A host's own pdf.js worker is not
 * forwarded: pdf.js refuses a worker of another version.
 */

export interface RichPdfViewport {
  width: number;
  height: number;
}

export interface RichPdfRenderTask {
  promise: Promise<void>;
  cancel: () => void;
}

export interface RichPdfPage {
  getViewport: (params: { scale: number }) => RichPdfViewport;
  render: (params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: RichPdfViewport;
  }) => RichPdfRenderTask;
  cleanup?: () => void;
}

export interface RichPdfDocument {
  numPages: number;
  getPage: (pageNumber: number) => Promise<RichPdfPage>;
  destroy: () => Promise<void> | void;
}

export interface RichPdfjs {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument: (params: Record<string, unknown>) => {
    promise: Promise<RichPdfDocument>;
    destroy: () => Promise<void> | void;
  };
}

export interface RichPdfjsConfig {
  /**
   * Resolves the host's PDF.js module. Required by `loadRichPdfjs`, which no longer imports
   * `pdfjs-dist` itself.
   */
  load?: () => Promise<RichPdfjs>;
  /** Worker URL, e.g. Vite's `import url from 'pdfjs-dist/build/pdf.worker.min.mjs?url'`. */
  workerSrc: string;
  /** Directory URLs (with a trailing slash) for the assets copied out of `pdfjs-dist`. */
  cMapUrl?: string;
  standardFontDataUrl?: string;
  wasmUrl?: string;
}

let config: RichPdfjsConfig | null = null;
let loadPromise: Promise<RichPdfjs> | null = null;

/** @deprecated See the module note. PDFs preview without it. */
export function configurePdfPreview(next: RichPdfjsConfig): void {
  config = next;
  loadPromise = null;
}

/** @deprecated See the module note. */
export function getPdfPreviewConfig(): RichPdfjsConfig | null {
  return config;
}

/** @deprecated See the module note. */
export function loadRichPdfjs(): Promise<RichPdfjs> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('PDF.js requires a browser environment'));
  }
  if (!config) return Promise.reject(new Error('PDF preview is not configured'));
  const { workerSrc, load } = config;
  if (!load) return Promise.reject(new Error('configurePdfPreview needs `load` to load PDF.js'));
  loadPromise ??= load().then(
    (pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;
      return pdfjs;
    },
    (error: unknown) => {
      loadPromise = null;
      throw error;
    }
  );
  return loadPromise;
}
