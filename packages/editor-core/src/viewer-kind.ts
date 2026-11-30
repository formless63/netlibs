import { containsControlCharacter } from './stable-link.ts';

/**
 * The preview a file gets. Every kind except `stl` is the key of the
 * `@formless63/viewers` viewer that renders it; `stl` predates the mesh viewer
 * and is rendered by it.
 */
export type RichViewerKind =
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'stl'
  | 'mesh'
  | 'gltf'
  | 'kicad'
  | 'gerber'
  | 'lbx';

const IMAGE_EXTENSIONS = new Set(['avif', 'gif', 'jpeg', 'jpg', 'png', 'webp']);
const AUDIO_EXTENSIONS = new Set(['aac', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'wav']);
const VIDEO_EXTENSIONS = new Set(['m4v', 'mov', 'mp4', 'ogv', 'webm']);
const MESH_EXTENSIONS = new Set(['3mf', 'obj', 'off', 'ply']);
const GLTF_EXTENSIONS = new Set(['glb', 'gltf']);
const KICAD_EXTENSIONS = new Set(['kicad_pcb', 'kicad_sch']);
/** Gerber layers by their usual KiCad/Protel names, and Excellon drill files. */
const GERBER_EXTENSIONS = new Set([
  'gbr',
  'ger',
  'gtl',
  'gts',
  'gto',
  'gtp',
  'gbl',
  'gbs',
  'gbo',
  'gbp',
  'gko',
  'gm1',
  'drl',
  'xnc'
]);

const KIND_BY_CONTENT_TYPE: Readonly<Record<string, RichViewerKind>> = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'image/avif': 'image',
  'application/pdf': 'pdf',
  'model/stl': 'stl',
  'application/sla': 'stl',
  'model/x.stl-ascii': 'stl',
  'model/x.stl-binary': 'stl',
  'model/obj': 'mesh',
  'model/3mf': 'mesh',
  'application/vnd.ms-package.3dmanufacturing-3dmodel+xml': 'mesh',
  'model/gltf-binary': 'gltf',
  'model/gltf+json': 'gltf',
  'application/x-kicad-pcb': 'kicad',
  'application/x-kicad-schematic': 'kicad',
  'application/vnd.gerber': 'gerber'
};

function fileExtension(filename: string): string {
  const cleanFilename = filename.split(/[?#]/, 1)[0] ?? '';
  const extension = cleanFilename.includes('.') ? cleanFilename.split('.').pop() : null;
  return extension?.toLowerCase() ?? '';
}

export function richViewerKindForFilename(filename: string): RichViewerKind | null {
  const extension = fileExtension(filename);
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (extension === 'pdf') return 'pdf';
  if (extension === 'stl') return 'stl';
  if (MESH_EXTENSIONS.has(extension)) return 'mesh';
  if (GLTF_EXTENSIONS.has(extension)) return 'gltf';
  if (KICAD_EXTENSIONS.has(extension)) return 'kicad';
  if (GERBER_EXTENSIONS.has(extension)) return 'gerber';
  if (extension === 'lbx') return 'lbx';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  return null;
}

/**
 * The preview for a declared MIME type. Generic types (`application/octet-stream`,
 * `application/zip`, `text/plain`) never match: such files preview by name.
 * `application/vnd.ms-pki.stl` is a certificate trust list, not a mesh.
 */
export function richViewerKindForContentType(contentType: string): RichViewerKind | null {
  const normalized = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const known = Object.hasOwn(KIND_BY_CONTENT_TYPE, normalized)
    ? KIND_BY_CONTENT_TYPE[normalized]
    : undefined;
  if (known) return known;
  if (normalized.startsWith('audio/')) return 'audio';
  if (normalized.startsWith('video/')) return 'video';
  return null;
}

/**
 * Whether a resolver-provided media URL may be loaded by a viewer: a
 * root-relative path, an absolute http(s) URL, or an in-page blob.
 */
export function isSafeMediaUrl(value: string): boolean {
  if (value.length === 0 || containsControlCharacter(value) || value.includes('\\')) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  try {
    return ['http:', 'https:', 'blob:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
