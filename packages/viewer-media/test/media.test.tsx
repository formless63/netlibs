// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { fixture, mount, registerCleanup, waitFor } from '../../../scripts/test-utils.tsx';
import {
  audioDefinition,
  AudioViewer,
  HtmlViewer,
  imageDefinition,
  ImageViewer,
  TextViewer,
  VideoViewer,
} from '../src/index.ts';
import { withLocalOnlyPolicy } from '../src/html-viewer.tsx';

registerCleanup();

describe('HtmlViewer', () => {
  const source = new Blob([fixture('hostile.html')], { type: 'text/html' });

  it('keeps the sandbox EMPTY and blocks remote content by default', async () => {
    const el = await mount(<HtmlViewer name='a.html' source={source} />);
    await waitFor(() => el.querySelector('iframe') !== null);
    const frame = el.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
  });

  it('can allow remote content without ever loosening the sandbox', async () => {
    const el = await mount(<HtmlViewer remoteContent source={source} />);
    await waitFor(() => el.querySelector('iframe') !== null);
    expect(el.querySelector('iframe')!.getAttribute('srcdoc')).not.toContain(
      'Content-Security-Policy',
    );
    expect(el.querySelector('iframe')!.getAttribute('sandbox')).toBe('');
  });

  it('inserts the policy after a doctype, so documents stay out of quirks mode', () => {
    expect(withLocalOnlyPolicy('\n<!-- hi --><!DOCTYPE html><p>x')).toMatch(
      /^\n<!-- hi --><!DOCTYPE html><meta http-equiv/,
    );
    expect(withLocalOnlyPolicy('<p>x')).toMatch(/^<meta/);
  });

  it('falls back to an image when the page was never captured', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 503 }));
    const el = await mount(<HtmlViewer fallbackImage='/shot.png' source='/page.html' />);
    await waitFor(() => el.querySelector('img') !== null);
    expect(el.querySelector('img')!.getAttribute('src')).toBe('/shot.png');
  });
});

describe('ImageViewer', () => {
  it('reports the natural shape, then degrades if decoding fails', async () => {
    const onIntrinsicAspectRatio = vi.fn();
    const onStatusChange = vi.fn();
    const el = await mount(
      <ImageViewer {...{ onIntrinsicAspectRatio, onStatusChange }} source='/a.png' />,
    );
    const img = el.querySelector('img')!;
    Object.defineProperties(img, { naturalWidth: { value: 64 }, naturalHeight: { value: 32 } });
    await act(async () => img.dispatchEvent(new Event('load')));
    expect(onIntrinsicAspectRatio).toHaveBeenCalledWith(2);
    expect(onStatusChange).toHaveBeenLastCalledWith('ready');
    await act(async () => img.dispatchEvent(new Event('error')));
    expect(el.querySelector('[data-fv-error="parse-failed"]')).not.toBeNull();
  });

  it('sniffs common raster formats', () => {
    expect(imageDefinition.sniff!(fixture('gradient.png'))).toBe(true);
    expect(imageDefinition.sniff!(fixture('three-pages.pdf'))).toBe(false);
  });
});

describe('TextViewer', () => {
  it('shows markup verbatim and truncates huge files until asked', async () => {
    const el = await mount(
      <TextViewer maxCharacters={10} source={new Blob(['<b>x</b>'.repeat(10)])} />,
    );
    await waitFor(() => el.querySelector('pre') !== null);
    expect(el.querySelector('b')).toBeNull();
    expect(el.querySelector('pre')!.textContent).toHaveLength(10);
    await act(async () => el.querySelector('button')!.click());
    expect(el.querySelector('pre')!.textContent).toHaveLength(80);
  });
});

describe('AudioViewer and VideoViewer', () => {
  it('hand a URL to the element directly and report ready on metadata', async () => {
    const onStatusChange = vi.fn();
    const el = await mount(<AudioViewer name='a.mp3' onStatusChange={onStatusChange} source='/a.mp3' />);
    await waitFor(() => el.querySelector('audio') !== null);
    const audio = el.querySelector('audio')!;
    expect(audio.getAttribute('src')).toBe('/a.mp3');
    expect(audio.hasAttribute('controls')).toBe(true);
    expect(audio.getAttribute('preload')).toBe('metadata');
    expect(onStatusChange).not.toHaveBeenCalledWith('ready');
    await act(async () => audio.dispatchEvent(new Event('loadedmetadata')));
    expect(onStatusChange).toHaveBeenLastCalledWith('ready');
  });

  it('read through the adapter as a blob URL, never the raw URL', async () => {
    const { ViewerProvider } = await import('@formless63/viewer-core');
    const fetch = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:media');
    const el = await mount(
      <ViewerProvider adapter={{ fetch }}>
        <VideoViewer name='v.webm' source='/secret/v.webm' />
      </ViewerProvider>,
    );
    await waitFor(() => el.querySelector('video') !== null);
    expect(fetch).toHaveBeenCalled();
    expect(el.querySelector('video')!.getAttribute('src')).toBe('blob:media');
  });

  it('report the video shape, and degrade when the file cannot be decoded', async () => {
    const onIntrinsicAspectRatio = vi.fn();
    const el = await mount(<VideoViewer onIntrinsicAspectRatio={onIntrinsicAspectRatio} source='/v.mp4' />);
    await waitFor(() => el.querySelector('video') !== null);
    const video = el.querySelector('video')!;
    Object.defineProperties(video, { videoWidth: { value: 160 }, videoHeight: { value: 90 } });
    await act(async () => video.dispatchEvent(new Event('loadedmetadata')));
    expect(onIntrinsicAspectRatio).toHaveBeenCalledWith(160 / 90);
    await act(async () => video.dispatchEvent(new Event('error')));
    expect(el.querySelector('[data-fv-error="parse-failed"]')).not.toBeNull();
  });

  it('sniffs self-identifying audio containers', () => {
    expect(audioDefinition.sniff!(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))).toBe(true);
    expect(audioDefinition.sniff!(new TextEncoder().encode('ID3\u0004'))).toBe(true);
    expect(audioDefinition.sniff!(fixture('gradient.png'))).toBe(false);
  });
});
