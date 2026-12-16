type Vec3 = [number, number, number];

export interface PerspectiveCameraOptions {
  min: Readonly<Vec3>;
  max: Readonly<Vec3>;
  /** From the center of the bounds toward the camera. */
  direction: Readonly<Vec3>;
  /** Preferred screen up. The fit makes it perpendicular to direction. */
  up: Readonly<Vec3>;
  verticalFovDegrees: number;
  /** Viewport width divided by height. */
  aspect: number;
  /** Multiply projected extents before fitting. Defaults to 1. */
  padding?: number;
  /** Multiply the fitted distance, including depth. Defaults to 1. */
  distanceScale?: number;
  /** Lower bound in scene units, applied last. Required for a single point. */
  minDistance?: number;
}

export interface PerspectiveCameraFit {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  distance: number;
  /** Depths along the viewing axis, for choosing clipping planes. */
  nearestDepth: number;
  farthestDepth: number;
}

export class CameraFitError extends RangeError {
  override readonly name = 'CameraFitError';
  readonly kind = 'invalid-camera-fit';
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross([x, y, z]: Vec3, [a, b, c]: Vec3): Vec3 {
  return [y * c - z * b, z * a - x * c, x * b - y * a];
}

function unit([x, y, z]: Readonly<Vec3>): Vec3 {
  const length = Math.hypot(x, y, z);
  if (!Number.isFinite(length) || !length) {
    throw new CameraFitError('Camera axes must have finite, nonzero lengths');
  }
  return [x / length, y / length, z / length];
}

/** Frame an axis-aligned box with a symmetric perspective projection. */
export function fitPerspectiveCamera(options: PerspectiveCameraOptions): PerspectiveCameraFit {
  const {
    min,
    max,
    verticalFovDegrees,
    aspect,
    padding = 1,
    distanceScale = 1,
    minDistance = 0,
  } = options;
  if (
    ![min, max, options.direction, options.up].every(
      (v) =>
        Array.isArray(v) &&
        v.length === 3 &&
        Number.isFinite(v[0]) &&
        Number.isFinite(v[1]) &&
        Number.isFinite(v[2]),
    ) ||
    min[0] > max[0] ||
    min[1] > max[1] ||
    min[2] > max[2]
  ) {
    throw new CameraFitError('Expected finite xyz triples and ordered bounds');
  }
  if (
    ![verticalFovDegrees, aspect, padding, distanceScale, minDistance].every(Number.isFinite) ||
    verticalFovDegrees <= 0 ||
    verticalFovDegrees >= 180 ||
    aspect <= 0 ||
    padding < 1 ||
    distanceScale < 1 ||
    minDistance < 0
  ) {
    throw new CameraFitError('Invalid field of view, aspect, padding or distance');
  }

  const direction = unit(options.direction);
  let right = cross(unit(options.up), direction);
  // For parallel axes choose a stable roll. Looking from +Y uses -Z as screen up.
  if (Math.hypot(...right) < 1e-12) {
    right = cross(
      Math.abs(direction[1]) > 0.9 ? [0, 0, -Math.sign(direction[1])] : [0, 1, 0],
      direction,
    );
  }
  right = unit(right);
  const up = unit(cross(direction, right));
  const target: Vec3 = [min[0] / 2 + max[0] / 2, min[1] / 2 + max[1] / 2, min[2] / 2 + max[2] / 2];
  const slope = Math.tan((verticalFovDegrees * Math.PI) / 360);
  let fit = 0;
  let closest = -Infinity;
  let farthest = Infinity;
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) {
        const offset: Vec3 = [x - target[0], y - target[1], z - target[2]];
        const toward = dot(offset, direction);
        const extent = Math.max(Math.abs(dot(offset, right)) / aspect, Math.abs(dot(offset, up)));
        // Each corner needs enough depth for its own projected width and height.
        fit = Math.max(fit, toward + (padding * extent) / slope);
        closest = Math.max(closest, toward);
        farthest = Math.min(farthest, toward);
      }
    }
  }

  let distance = Math.max(minDistance, fit * distanceScale);
  // An end-on line can put the camera exactly at its nearest endpoint.
  if (distance === closest) distance *= 1.01;
  if (distance === 0) throw new CameraFitError('Point bounds require a positive minDistance');
  const position: Vec3 = [
    target[0] + distance * direction[0],
    target[1] + distance * direction[1],
    target[2] + distance * direction[2],
  ];
  const nearestDepth = distance - closest;
  const farthestDepth = distance - farthest;
  // Far from the origin, rounding can put the camera on the front face.
  // Keep position error below one part per million of the available clearance.
  const error = Math.hypot(
    position[0] - target[0] - distance * direction[0],
    position[1] - target[1] - distance * direction[1],
    position[2] - target[2] - distance * direction[2],
  );
  if (
    !Number.isFinite(error) ||
    !Number.isFinite(farthestDepth) ||
    nearestDepth <= 0 ||
    error > nearestDepth * 1e-6
  ) {
    throw new CameraFitError('Insufficient precision to fit bounds. Move the origin closer.');
  }
  return { position, target, up, distance, nearestDepth, farthestDepth };
}
