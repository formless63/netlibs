'use client';

import {
  disposeViewerUrl,
  loadViewerUrl,
  useResolvedSource,
  useViewerLoad,
  ViewerError,
  ViewerFailure,
  ViewerLoading,
  ViewerRoot,
  type ViewerProps,
} from '@formless63/viewer-core';

/**
 * The browser's own `<audio>` and `<video>` players. A URL input is handed to
 * the element directly, which keeps streaming and range requests; with an
 * adapter `fetch` or an in-memory input the bytes arrive first as a `blob:` URL.
 * `ready` is reported once metadata has loaded, so an undecodable file fails.
 */
function MediaPlayer({ kind, ...props }: ViewerProps & { kind: 'audio' | 'video' }) {
  const { controls = true, className, style, onStatusChange, onIntrinsicAspectRatio } = props;
  const source = useResolvedSource(props);
  const { state, retry, fail } = useViewerLoad(source, loadViewerUrl, {
    dispose: disposeViewerUrl,
    onStatusChange,
    deferReady: true,
  });
  const name = source.file.name;
  const label = kind === 'audio' ? 'Audio' : 'Video';
  const media = {
    'aria-label': name ? `${label}: ${name}` : label,
    className: 'fv-fill',
    controls,
    onError: () => fail(new ViewerError('parse-failed', `The ${kind} could not be played`)),
    preload: 'metadata' as const,
    src: state.value?.url,
  };

  return (
    <ViewerRoot
      className={className}
      label={name ? `${label}: ${name}` : label}
      status={state.status}
      style={style}
      viewer={kind}
    >
      {state.status === 'error' ? (
        <ViewerFailure error={state.error} onRetry={retry} source={source} />
      ) : state.status === 'loading' ? (
        <ViewerLoading />
      ) : kind === 'audio' ? (
        <audio {...media} onLoadedMetadata={() => onStatusChange?.('ready')} />
      ) : (
        <video
          {...media}
          onLoadedMetadata={(event) => {
            const { videoWidth, videoHeight } = event.currentTarget;
            if (videoWidth > 0 && videoHeight > 0) {
              onIntrinsicAspectRatio?.(videoWidth / videoHeight);
            }
            onStatusChange?.('ready');
          }}
          playsInline
          style={{ objectFit: 'contain' }}
        />
      )}
    </ViewerRoot>
  );
}

export function AudioViewer(props: ViewerProps) {
  return <MediaPlayer {...props} kind='audio' />;
}

export function VideoViewer(props: ViewerProps) {
  return <MediaPlayer {...props} kind='video' />;
}
