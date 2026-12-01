import { afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';

import { FaxPdfError, createFaxCoverPdf, inspectFaxTiff } from '../src/index.ts';
import { createGhostscriptFaxConverter } from '../src/ghostscript.ts';

const hasGhostscript = spawnSync('gs', ['--version'], { stdio: 'ignore' }).status === 0;

async function samplePdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText('Fax conversion smoke test', { x: 60, y: 700, size: 24, font });
  return pdf.save();
}

describe('Ghostscript TIFF/F converter', () => {
  let directory: string | undefined;
  afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });

  it.skipIf(!hasGhostscript)('renders a real letter PDF to 1728px Group 4 TIFF and removes temporary files', async () => {
    directory = await mkdtemp(join(tmpdir(), 'netlibs-fax-pdf-test-'));
    const converter = createGhostscriptFaxConverter({ temporaryDirectory: directory });
    const result = await converter.convert(await samplePdf());
    expect(inspectFaxTiff(result)).toEqual({ pages: 1, widths: [1728] });
    expect(result.byteLength).toBeGreaterThan(100);
    expect(await readdir(directory)).toEqual([]);
    const cover = await createFaxCoverPdf({ from: 'Example LLC', message: 'Page one.' });
    const coverResult = await converter.convert(cover);
    expect(inspectFaxTiff(coverResult).pages).toBe(1);
  });

  it('rejects invalid PDF bytes and a missing converter without leaking content', async () => {
    const converter = createGhostscriptFaxConverter();
    await expect(converter.convert(new Uint8Array([1, 2, 3]))).rejects.toBeInstanceOf(FaxPdfError);
    const missing = createGhostscriptFaxConverter({ executable: '/not-a-real-ghostscript-binary' });
    await expect(missing.convert(await samplePdf())).rejects.toMatchObject({ code: 'conversion_unavailable' });
  });
});
