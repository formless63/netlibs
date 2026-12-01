import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import type { PreparedFax } from '@formless63/fax';

import { AsteriskFaxError, type FaxFileStager, type StagedFaxFiles } from './index.js';

export interface LocalTiffStagerOptions {
  /** Pre-existing absolute directory shared with the Asterisk service. */
  readonly directory: string;
}

function isTiff(bytes: Uint8Array): boolean {
  return bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a));
}

/**
 * Securely stages pre-rendered TIFF/F documents. Does not pretend to convert
 * PDFs or generate a cover page: those must be rendered upstream.
 */
export function createLocalTiffStager(options: LocalTiffStagerOptions): FaxFileStager {
  const directory = resolve(options.directory);
  if (!isAbsolute(options.directory) || !directory.startsWith('/') || !/^\/[A-Za-z0-9_./-]+$/.test(directory)) {
    throw new AsteriskFaxError('invalid_configuration');
  }
  return {
    async stage(fax: PreparedFax): Promise<StagedFaxFiles> {
      if (fax.cover || !fax.documents.length || fax.documents.some((document) =>
        document.contentType !== 'image/tiff' || !isTiff(document.bytes))) {
        throw new AsteriskFaxError('unsupported_document');
      }
      // Node mkdtemp creates a private 0700 directory. Run this service as the
      // same OS user as Asterisk, or use an explicit privileged staging bridge.
      const temporary = await mkdtemp(join(directory, 'netlibs-fax-'));
      const paths: string[] = [];
      try {
        for (let i = 0; i < fax.documents.length; i++) {
          const filename = join(temporary, `${String(i + 1).padStart(3, '0')}.tif`);
          await writeFile(filename, fax.documents[i]!.bytes, { flag: 'wx', mode: 0o600 });
          paths.push(filename);
        }
        return { paths, cleanup: () => rm(temporary, { recursive: true, force: true }) };
      } catch {
        await rm(temporary, { recursive: true, force: true });
        throw new AsteriskFaxError('invalid_staged_files');
      }
    }
  };
}
