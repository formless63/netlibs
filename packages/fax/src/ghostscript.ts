import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { FaxPdfError } from './pdf-errors.js';
import type { PdfToTiffConverter } from './pdf.js';
import { inspectFaxTiff } from './tiff.js';

export interface GhostscriptFaxOptions {
  /** Defaults to gs from PATH; no shell is ever involved. */
  readonly executable?: string;
  /** Parent directory must already exist; each conversion creates a private subdirectory. */
  readonly temporaryDirectory?: string;
  readonly timeoutMs?: number;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

async function execute(
  executable: string,
  arguments_: readonly string[],
  workingDirectory: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) throw new FaxPdfError('aborted');
  await new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [...arguments_], {
        cwd: workingDirectory,
        stdio: ['ignore', 'ignore', 'ignore'],
        shell: false,
        // Never inherit database, AMI or application secrets into a PDF parser.
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C' }
      });
    } catch {
      reject(new FaxPdfError('conversion_unavailable'));
      return;
    }
    let failure: FaxPdfError | undefined;
    const terminate = (error: FaxPdfError) => {
      failure = error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => terminate(new FaxPdfError('conversion_timeout')), timeoutMs);
    const aborted = () => terminate(new FaxPdfError('aborted'));
    signal?.addEventListener('abort', aborted, { once: true });
    child.once('error', () => { failure ??= new FaxPdfError('conversion_unavailable'); });
    child.once('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      if (failure) reject(failure);
      else if (code !== 0) reject(new FaxPdfError('conversion_failed'));
      else resolve();
    });
  });
}

/**
 * Spawn locally installed Ghostscript to create CCITT Group 4, 1-bit, 204x196dpi TIFF/F.
 * No PDF or stderr text is logged; inputs/outputs live in a private directory.
 *
 * Ghostscript is a native PDF parser: run it under OS/container sandbox limits
 * and keep it patched when accepting PDFs from untrusted sources.
 */
export function createGhostscriptFaxConverter(options: GhostscriptFaxOptions = {}): PdfToTiffConverter {
  const executable = options.executable ?? 'gs';
  const parent = options.temporaryDirectory ?? tmpdir();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxInputBytes = options.maxInputBytes ?? 20 * 1024 * 1024;
  const maxOutputBytes = options.maxOutputBytes ?? 30 * 1024 * 1024;
  if (!executable || /[\x00\r\n]/.test(executable) ||
    !isAbsolute(parent) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000 ||
    !Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 ||
    !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new FaxPdfError('conversion_unavailable');
  }
  return {
    async convert(pdf: Uint8Array, renderOptions: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
      if (!(pdf instanceof Uint8Array) || pdf.byteLength === 0 || pdf.byteLength > maxInputBytes) {
        throw new FaxPdfError('too_large');
      }
      if (renderOptions.signal?.aborted) throw new FaxPdfError('aborted');
      // PDFs may have a short binary prefix before their header.
      const header = new TextDecoder('latin1').decode(pdf.subarray(0, 1_024));
      if (!header.includes('%PDF-')) throw new FaxPdfError('invalid_pdf');
      const work = await mkdtemp(join(parent, 'netlibs-fax-pdf-'))
        .catch(() => { throw new FaxPdfError('conversion_unavailable'); });
      try {
        const input = join(work, 'source.pdf');
        const output = join(work, 'fax.tif');
        await writeFile(input, pdf, { flag: 'wx', mode: 0o600 });
        await execute(executable, [
          '-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dPDFSTOPONERROR',
          '-sDEVICE=tiffg4', '-r204x196', '-dAdjustWidth=1',
          '-dMaxStripSize=0', '-dTIFFDateTime=false',
          `-sOutputFile=${output}`, '-f', input
        ], work, timeoutMs, renderOptions.signal);
        const info = await stat(output).catch(() => { throw new FaxPdfError('conversion_failed'); });
        if (!info.isFile() || info.size === 0 || info.size > maxOutputBytes) throw new FaxPdfError('too_large');
        const tiff = new Uint8Array(await readFile(output));
        inspectFaxTiff(tiff);
        return tiff;
      } catch (error) {
        if (error instanceof FaxPdfError) throw error;
        throw new FaxPdfError('conversion_failed');
      } finally {
        await rm(work, { recursive: true, force: true })
          .catch(() => { throw new FaxPdfError('conversion_failed'); });
      }
    }
  };
}
