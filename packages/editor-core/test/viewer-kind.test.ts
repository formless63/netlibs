import { describe, expect, it } from 'bun:test';

import {
  richViewerKindForContentType,
  richViewerKindForFilename,
  isSafeMediaUrl
} from '../src/viewer-kind.ts';

describe('media viewer boundary', () => {
  it('accepts root-relative, http(s) and blob URLs only', () => {
    expect(isSafeMediaUrl('/media/abc?asset=page')).toBe(true);
    expect(isSafeMediaUrl('https://cdn.example.com/a.png')).toBe(true);
    expect(isSafeMediaUrl('blob:https://example.com/1')).toBe(true);
    expect(isSafeMediaUrl('//example.com/file')).toBe(false);
    expect(isSafeMediaUrl('/\\example.com')).toBe(false);
    expect(isSafeMediaUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMediaUrl('data:text/html,hi')).toBe(false);
    expect(isSafeMediaUrl('')).toBe(false);
  });

  it('maps only backend-inline-safe image formats', () => {
    expect(richViewerKindForContentType('image/png')).toBe('image');
    expect(richViewerKindForContentType('image/svg+xml')).toBeNull();
    expect(richViewerKindForFilename('diagram.svg')).toBeNull();
    expect(richViewerKindForFilename('manual.pdf')).toBe('pdf');
    expect(richViewerKindForFilename('enclosure.STL')).toBe('stl');
    expect(richViewerKindForContentType('model/stl; charset=binary')).toBe('stl');
    expect(richViewerKindForContentType('application/sla')).toBe('stl');
    expect(richViewerKindForContentType('application/vnd.ms-pki.stl')).toBeNull();
  });

  it('previews 3D models, KiCad, Gerber and label files by name', () => {
    expect(richViewerKindForFilename('bracket.3MF')).toBe('mesh');
    expect(richViewerKindForFilename('part.obj')).toBe('mesh');
    expect(richViewerKindForFilename('scan.ply')).toBe('mesh');
    expect(richViewerKindForFilename('robot.glb')).toBe('gltf');
    expect(richViewerKindForFilename('main.kicad_pcb')).toBe('kicad');
    expect(richViewerKindForFilename('main.kicad_sch')).toBe('kicad');
    expect(richViewerKindForFilename('board-F_Cu.gtl')).toBe('gerber');
    expect(richViewerKindForFilename('board.drl')).toBe('gerber');
    expect(richViewerKindForFilename('cable.lbx')).toBe('lbx');
    for (const name of ['a.step', 'a.kicad_mod', 'a.kicad_pro', 'a.zip', 'a.docx', 'a.sch']) {
      expect(richViewerKindForFilename(name)).toBeNull();
    }
  });

  it('maps specific model types and never a generic one', () => {
    expect(richViewerKindForContentType('model/gltf-binary')).toBe('gltf');
    expect(richViewerKindForContentType('model/3mf')).toBe('mesh');
    expect(richViewerKindForContentType('application/x-kicad-pcb')).toBe('kicad');
    expect(richViewerKindForContentType('application/octet-stream')).toBeNull();
    expect(richViewerKindForContentType('application/zip')).toBeNull();
    expect(richViewerKindForContentType('toString')).toBeNull();
  });
});
