# @formless63/viewer-core

Shared pieces: sources, adapters, the format registry, `FileViewer`, pan/zoom and theme colours.

Every other file viewer package depends on this one. Install exactly one copy, and import `@formless63/viewer-core/styles.css` once.

[Formats and limits](https://github.com/formless63/netlibs/blob/main/docs/viewers/formats.md) ·
[Integration](https://github.com/formless63/netlibs/blob/main/docs/viewers/integration.md)

## Fit a perspective camera

Import the optional camera helper to frame an axis-aligned box with a centered perspective
projection. This entry loads no React, browser APIs or rendering engine. It returns a new
pose and leaves the viewers and saved camera state alone.

```ts
import { fitPerspectiveCamera } from '@formless63/viewer-core/camera';

const fit = fitPerspectiveCamera({
  min: [-3, -1, 0],
  max: [5, 1, 2],
  direction: [-1, 1, 1], // from target to camera
  up: [0, 1, 0],
  verticalFovDegrees: 45,
  aspect: 16 / 9, // viewport width / height
  padding: 1.2,
});
```

Use `position`, `target` (the box center) and `up` together. The helper makes `up`
perpendicular to the viewing axis. If the axes are parallel it chooses a stable orientation.
Looking from +Y or −Y with Y up gives screen up −Z or +Z respectively.

`padding` multiplies projected extents before fitting all eight corners. `distanceScale`
multiplies the resulting distance including depth. Both default to 1 and must be at least 1.
`minDistance` sets a final lower bound. An end-on line gets 1% clearance if the camera
would land on the endpoint. A single point needs a positive `minDistance`.

All lengths, including `distance`, use the input units. Choose clipping planes for your
scene with `0 < near < fit.nearestDepth` and `far > fit.farthestDepth`. These depths
cover only the supplied bounds. To expand existing positive clipping planes, use
`Math.min(existingNear, fit.nearestDepth / 2)` and
`Math.max(existingFar, fit.farthestDepth * 1.1)`.
Refit when the aspect or field of view changes.

`CameraFitError` signals invalid inputs or a fit outside numeric range. Supply finite
xyz triples, ordered bounds, nonzero axes, positive aspect, a vertical field of view
strictly between 0 and 180 degrees, and finite scales and distances. If rounding the
camera position loses more than one part per million of the nearest depth, fit and
render in a local frame with its origin closer to the box.
