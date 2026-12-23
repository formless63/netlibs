# @formless63/viewer-model

`MeshViewer` (STL, OBJ, PLY, OFF, 3MF) and `GltfViewer` (GLB, glTF).

Set `configureGltf({ dracoDecoderLocation })` to avoid model-viewer's CDN download for compressed models.

## three.js

Each engine keeps the three.js version it was built with: online-3d-viewer installs 0.176, and model-viewer's
own build contains 0.183. A page that loads both engines loads two copies, whatever three.js version your app
uses. The `three` dependency here only satisfies model-viewer's peer range; you need no `overrides`.

If your app registers `<model-viewer>` itself, do so before the first glTF file opens: this package then uses
that element. Registering a different build of it afterwards throws.

[Formats and limits](https://github.com/formless63/netlibs/blob/main/docs/viewers/formats.md) ·
[Integration](https://github.com/formless63/netlibs/blob/main/docs/viewers/integration.md)
