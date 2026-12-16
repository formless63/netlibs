import { expect, test } from 'bun:test';

import { CameraFitError, fitPerspectiveCamera } from '../src/camera.ts';

const front = {
  min: [1, 1, 2],
  max: [9, 3, 8],
  direction: [0, 0, 2],
  up: [0, 3, 1],
  verticalFovDegrees: 90,
  aspect: 2,
} as const;

test('extent padding and scaling the full distance have distinct depth behavior', () => {
  const padded = fitPerspectiveCamera({ ...front, padding: 1.5 });
  expect(padded.target).toEqual([5, 2, 5]);
  expect(padded.distance).toBeCloseTo(3 + 2 * 1.5);
  expect(padded.position[2]).toBeCloseTo(11);
  expect(padded.nearestDepth).toBeCloseTo(3);
  expect(padded.farthestDepth).toBeCloseTo(9);
  const scaled = fitPerspectiveCamera({ ...front, distanceScale: 1.5 });
  expect(scaled.distance).toBeCloseTo((3 + 2) * 1.5);
});

test('all corners of a long box fit an oblique view at different scales and aspects', () => {
  for (const scale of [1e-10, 1, 1000]) {
    for (const aspect of [0.5, 2]) {
      const { position, up, distance } = fitPerspectiveCamera({
        ...front,
        min: [-60 * scale, -scale, -2 * scale],
        max: [60 * scale, scale, 2 * scale],
        direction: [1, 1, 1],
        up: [0, 1, 0],
        aspect,
      });
      expect(up[1]).toBeCloseTo(2 / Math.sqrt(6), 12);
      let largest = 0;
      // Project from the returned position onto the known basis at a 90 degree vertical FOV.
      for (const x of [-60, 60])
        for (const y of [-1, 1])
          for (const z of [-2, 2]) {
            const dx = x - position[0] / scale;
            const dy = y - position[1] / scale;
            const dz = z - position[2] / scale;
            const depth = -(dx + dy + dz) / Math.sqrt(3);
            expect(depth).toBeGreaterThan(0);
            const horizontal = Math.abs(dx - dz) / (Math.sqrt(2) * aspect * depth);
            const vertical = Math.abs(2 * dy - dx - dz) / (Math.sqrt(6) * depth);
            largest = Math.max(largest, horizontal, vertical);
          }
      expect(largest).toBeCloseTo(1, 12);
      expect(position[0] / distance).toBeCloseTo(1 / Math.sqrt(3), 12);
    }
  }
});

test('parallel axes keep the screen right fixed at both poles', () => {
  for (const sign of [1, -1]) {
    const { up } = fitPerspectiveCamera({ ...front, direction: [0, sign, 0], up: [0, 1, 0] });
    expect(up[2]).toBe(-sign);
  }
});

test('end-on lines stay in front and a point takes its scale from the caller', () => {
  const line = fitPerspectiveCamera({ ...front, min: [9, 3, 2] });
  expect(line.nearestDepth).toBeGreaterThan(0);
  const point = { ...front, min: front.max };
  expect(() => fitPerspectiveCamera(point)).toThrow(CameraFitError);
  expect(fitPerspectiveCamera({ ...point, minDistance: 2 }).position).toEqual([9, 3, 10]);
});

test('small translated bounds work until rounding loses the clearance', () => {
  const tiny = fitPerspectiveCamera({
    ...front,
    min: [2, -1, 0.5],
    max: [2 + 1e-9, -1 + 3e-9, 0.5 + 1e-9],
  });
  expect(tiny.position[2]).toBeGreaterThan(0.5 + 1e-9);
  expect(() =>
    fitPerspectiveCamera({
      ...front,
      min: [0, 0, 1e12 - 1],
      max: [1e-6, 1e-6, 1e12 + 1],
    }),
  ).toThrow(CameraFitError);
});

test('rejects invalid camera axes, bounds and projection parameters', () => {
  for (const invalid of [
    { direction: [0, 0, 0] },
    { up: [0, 0, NaN] },
    { min: [10, 0, 0] },
    { aspect: 0 },
    { verticalFovDegrees: 180 },
    { distanceScale: Infinity },
    { padding: 0.9 },
    { minDistance: -1 },
  ] as const) {
    expect(() => fitPerspectiveCamera({ ...front, ...invalid })).toThrow(CameraFitError);
  }
});
