# WebGL streamline visualizer

A library for visualizing streamlines with moving particles, powered by WebGL.
The visualizer can be run with velocity fields from any source, but has a
MapLibre map layer that fetches WMS data from a FEWS WMS service.

This library uses WebGL to propagate particles along the streamlines of a
velocity field and visualize their tracks. Both the propagation and the
visualization is powered by the user's GPU, allowing the visualization to run
with thousands of particles at high FPS, even on mobile phones.

## Installation and entry points

The package has three entry points. Install only the peer dependencies of the
ones you use; all of them are optional, so npm does not install them for you.

| Import from `@deltares/webgl-streamline-visualizer` | Contents | Also install |
| --- | --- | --- |
| `.` (the package itself) | Visualisers, velocity fields and images, colormaps, styles | nothing |
| `./maplibre` | `GeographicStreamlineLayer`, `GeographicArrowLayer`: MapLibre layers for any velocity source | `maplibre-gl` |
| `./wms` | `WMSStreamlineLayer` and the `fetchWMS…` functions for FEWS WMS | `maplibre-gl` |

```bash
# Core only
npm install @deltares/webgl-streamline-visualizer
# With ./maplibre or ./wms
npm install @deltares/webgl-streamline-visualizer maplibre-gl@^6.16.0
```

The layers take colormaps, styles and velocity fields from the core:

```typescript
import { Colormap, StreamlineStyle } from '@deltares/webgl-streamline-visualizer'
import { GeographicStreamlineLayer } from '@deltares/webgl-streamline-visualizer/maplibre'
```

The package is ESM only. TypeScript needs `moduleResolution` set to `bundler`,
`node16` or `nodenext` to find the entry points.

### Migrating from 5.x

This is a breaking change: the package itself no longer exports the map layers
and WMS functions, and no longer installs `maplibre-gl`.

1. Change the imports of the names below. All others stay where they were, and
   no API changed apart from the import path.

   | Name | Import from |
   | --- | --- |
   | `GeographicStreamlineLayer`, `GeographicStreamlineLayerOptions` | `…/maplibre` |
   | `GeographicArrowLayer`, `GeographicArrowLayerOptions` | `…/maplibre` |
   | `WMSStreamlineLayer`, `WMSStreamlineLayerOptions` | `…/wms` |
   | `fetchWMSAvailableTimesAndElevations`, `fetchWMSColormap` | `…/wms` |
   | `fetchWMSVelocityField`, `WMSVelocityFieldOptions` | `…/wms` |

   ```diff
   -import { StreamlineStyle, WMSStreamlineLayer } from '@deltares/webgl-streamline-visualizer'
   +import { StreamlineStyle } from '@deltares/webgl-streamline-visualizer'
   +import { WMSStreamlineLayer } from '@deltares/webgl-streamline-visualizer/wms'
   ```

2. Add `maplibre-gl` to the dependencies of your application if you use
   `./maplibre` or `./wms`, in the version given above. Optional peer
   dependencies still constrain versions: npm reports a conflict if your
   application itself depends on an older MapLibre, even if you only use the
   core.

## Usage with MapLibre and FEWS WMS

This library has been primarily developed for use with
[MapLibre](https://maplibre.org/) and [FEWS Web Mapping
Service](https://publicwiki.deltares.nl/display/FEWSDOC/FEWS+Web+Mapping+Service+with+time+support%3A+WMS-T).

It can be added to an existing MapLibre map with:

```typescript
import { WMSStreamlineLayer } from '@deltares/webgl-streamline-visualizer/wms'

// Create new animated streamlines layer based on options.
const layer = new WMSStreamlineLayer('streamlines', options)

// Add the layer to the MapLibre map.
map.addLayer(layer)

// Initialise the streamlines by a.o. fetching a velocity field.
await layer.initialise()
```

Refer to [`examples/maplibre_basic.ts`](examples/maplibre_basic.ts) for the full
example.

### Velocity TIFF encoding

The built-in TIFF loader accepts FEWS `GetMap` responses with
`convertVectortoRG=true`, not arbitrary spatial GeoTIFFs. It supports classic
big-endian (`MM`) and little-endian (`II`) strip-organized TIFFs, either
uncompressed (`Compression=1`) or LZW-compressed (`Compression=5`, no
predictor), with chunky (`PlanarConfiguration=1`) unsigned 8-bit RGB bands
where U is in red and V is in green, optionally followed by an unassociated
alpha band (`ExtraSamples=2`). Tiled TIFFs, BigTIFF, other compressions,
predictors, premultiplied alpha, and other band layouts are rejected.

FEWS stores `[uOffset, vOffset, 0, 0, 0, 0]` in `ModelTiepoint` and
`[uIncrement, vIncrement, 0]` in `ModelPixelScale`. Components are decoded as
`byte * increment + offset`. These are velocity metadata, not standard spatial
tiepoints or pixel sizes. Non-finite metadata, spatial tiepoints, transformation
matrices, and non-empty spatial GeoKey directories are rejected.

Pixels with both R and G equal to 255 are missing. Fully transparent pixels
and pixels where either velocity band matches an explicitly declared
`GDAL_NODATA` byte value are also treated as missing. Without that declaration,
a single velocity band equal to 255 remains valid.

## Examples

A hosted version of some of the examples can be found on the [GitHub Pages](https://deltares.github.io/webgl-streamline-visualizer/).

## Standalone usage

The core of the WebGL streamline visualizer can also be used standalone, for
example for integrating with your map library or velocity field source of
choice.

### Build a velocity field from components

In screen mode (`StreamlineVisualiser.setVelocityImage`), the image covers the
viewport's bounding box in EPSG:3857. Supply one eastward (`u`) and one
northward (`v`) component per pixel, ordered west to east within each row and
starting with the northernmost row. This 3 × 2 field flows east in the north
and north in the south, with a missing pixel in the top row:

```typescript
import {
  VelocityImage,
  type StreamlineVisualiser
} from '@deltares/webgl-streamline-visualizer'

function setField(visualiser: StreamlineVisualiser) {
  const u = new Float32Array([
    2, NaN, 2,
    0,   0, 0
  ])
  const v = new Float32Array([
    0, NaN, 0,
    1,   1, 1
  ])
  const image = VelocityImage.fromComponents(u, v, 3, 2)
  visualiser.setVelocityImage(image, true) // Reset particles for the new field.
}
```

`VelocityImage.fromComponents` quantises valid values to bytes `0..254` and
marks a pixel missing if either component is non-finite (for example `NaN`).

When constructing a `VelocityImage` directly from raw bytes
(`new VelocityImage(data, width, height, uOffset, vOffset, uScale, vScale)`
with a `Uint8Array` or `Uint8ClampedArray`), follow the same data contract:

- **Channel layout**: row-major RGB or RGBA, inferred from `data.length`
  (`3 * width * height` or `4 * width * height`). Red holds `u`, green holds
  `v`, blue is unused, and optional alpha marks missing pixels.
- **Normalised scales**: red and green decode as
  `byte / 255 * scale + offset`. `uScale` and `vScale` are per normalised texel
  value (`0..1`), not per byte, so multiply a per-byte increment by `255` to
  get the scale.
- **Row order**: rows run north to south, and columns west to east.
- **Bounds**: in screen mode the image spans the viewport's EPSG:3857 bounding
  box; in geographic mode a `RegularVelocityChunk` supplies the grid.
- **Missing pixels**: a pixel is missing when both red and green are `255`
  (`R = G = 255`), or when alpha is `0` (`A = 0`).

See [`examples/vortex.ts`](examples/vortex.ts) and
[`examples/vortex-base.ts`](examples/vortex-base.ts) for a complete standalone
example.

## For developers

Install dependencies and initialize Playwright:

```bash
npm install
npx playwright install
```

Run a development server for the demo pages, listening for changes in the
source:

```bash
npm run dev
```

Run the linter on the library and examples:

```bash
npm run lint
```

Run a production build of the library:

```bash
npm run build
```

Then check the bundle sizes, and the packed package in a separate consumer
project:

```bash
npm run check:bundle
npm run check:package
```

The entry points are `src/index.ts`, `src/maplibre.ts` and `src/wms.ts`. Code
reachable from the first must not import `maplibre-gl`, not even types.

To build and view the examples run (note you may have to adapt base to '/' in [the examples config](vite-examples.config.ts) )

```bash
npm run build-examples
npm run preview
```

Run all tests, listening for change in the source:

```bash
npm run test
```

Run the GPU benchmarks in [bench](bench). They draw at 3840 × 2160 in headless
Chromium on the hardware GPU and report milliseconds per frame, GPU work
included. Set `VITE_BENCH_WIDTH` and `VITE_BENCH_HEIGHT` for another size, or
`BENCH_SOFTWARE_GL=1` to use SwiftShader.

```bash
npm run bench -- --out after.json
```

To measure a change, benchmark the commit before it with the same `bench/`
files, then compare on the same machine:

```bash
npm run bench -- --ref main --out before.json
npm run bench -- --compare before.json
```

Results vary by a few percent between runs; treat smaller differences as noise.

### Overlay and frame-rate limit

By default, `GeographicStreamlineLayer` makes MapLibre redraw the whole map in
every animation frame. Two options reduce that cost:

```ts
import { GeographicStreamlineLayer } from '@deltares/webgl-streamline-visualizer/maplibre'

const layer = new GeographicStreamlineLayer('wind', {
  numParticles: 12000,
  colormap,
  visualiserOptions,
  overlay: true, // animate on a separate canvas
  maxFps: 30 // limit the frame rate, with or without the overlay
})
```

- `overlay` draws the particles on their own canvas. The map is only redrawn
  when it changes itself. The canvas lies above **all** map layers, whatever the
  position of the layer in the style, so labels end up below the particles.
  Leave it off if the labels must stay on top.
- `maxFps` limits the frame rate of the animation. Without `overlay`, it limits
  how often the layer makes MapLibre redraw the map, and labels stay on top.
- `overlayMaxFps` limits the frame rate in overlay mode only, as it does for
  `WMSStreamlineLayer`, and takes precedence over `maxFps` there.

While the camera moves, the particles are drawn with every frame of the map,
regardless of the limit, so that they do not lag behind it. Low limits interact
with two other options: time steps longer than `maxDt` (0.1 seconds by default)
are shortened, so particles slow down below 10 frames per second, and particle
ages are redistributed if a frame takes more than a tenth of `maxAge`.

The overlay has its own WebGL context, and textures cannot be shared between
contexts. The texture of a `VelocityTextureField` must therefore be created in
`layer.context`, which is available once the layer is on the map and changes
when the layer is added again. Set a field with a new texture then, as the old
one is lost with its context. Velocity fields that are uploaded by the library,
such as `RegularVelocityChunk`, need no special care.

### Trail resolution

Trails are drawn into a texture as large as the drawing buffer. On high-DPI
screens a smaller texture saves GPU time and memory. Both visualisers and both
layers accept `trailResolutionScale`, a number in (0, 1] or `'auto'`:

```ts
await layer.setVisualiserOptions({ trailResolutionScale: 'auto' })
```

- `1` (the default) draws trails at device resolution, for the sharpest result.
- `'auto'` uses `min(1, 1 / devicePixelRatio)`: one trail texel per CSS pixel.
  At a device pixel ratio of 2 this takes a quarter of the memory. Trails look
  softer, with less smooth edges. The rest of the image stays sharp.

A particle is drawn half its `particleSize` wide, in CSS pixels. `'auto'` keeps
at least two texels across it, or across the short side of a rectangle, so it
lowers the resolution less for particles smaller than 4. At a ratio of 2, a
`particleSize` of 3 gives a scale of 0.67, and 2 or less stays at full
resolution. The scale follows changes of the particle size and the device pixel
ratio. Trails are cleared when the texture size changes.

### Adaptive particle density

Both visualisers accept two independent options, off by default. Try them in
the globe demo or pass them to `updateOptions` on a visualiser.

```ts
await visualiser.updateOptions({ adaptiveDensity: true, densityHeatmap: true })
```

- `adaptiveDensity` favours less crowded regions when particles respawn.
  It keeps the particle budget fixed and leaves existing trajectories alone.
- `densityHeatmap` overlays blue for sparse cells and orange for crowded
  cells. Near-target cells are transparent. Turn correction off to inspect
  the original distribution. The overlay measures particle centres, not trails.

The GPU estimates valid coverage from 64 samples per cell. After a coverage
change, the renderer reads the four-byte area total asynchronously and resizes
the grid to target about 30 particles per fully covered cell, up to 128 cells
per axis. Particle positions and per-cell counts stay on the GPU. The heatmap
and respawn logic interpolate the four neighbouring density errors, weighting
each by its valid coverage. Errors are smoothed over about 0.3 seconds. Targets describe visual density,
not physical concentration. Fast inflow can still leave gaps between respawns.
Coverage is sampled, so very narrow channels can be missed. The four byte
counters per cell saturate at 255 each in especially crowded areas.

### Bounding-box inflow and boundary overlay

Enable either option independently. Both default to false.

```ts
await layer.setVisualiserOptions({
  inflowSeeding: true,
  boundaryOverlay: true
})
```

In the globe demo, select **Regional field** to expose the four edges of
a cropped wind field. The overlay marks inward flow in green, outward flow
in red, and missing or tangential flow in grey. It follows the outer cell
edges of the geographic grid or the extent of the planar velocity image.
Geographic grids that wrap in longitude have no east or west boundary.

When a live particle crosses the box, the GPU samples twelve positions per
side and chooses a valid incoming trajectory weighted by inward animation
speed and edge length. Geographic weights account for projected area, including
foreshortening at the globe horizon. The replacement advances a random fraction of one
simulation step and keeps its age. If no candidate qualifies, the usual
area spawning takes over. Interior missing cells and the globe horizon
do not create inflow edges.

The particle count stays fixed. Narrow inlets can be missed by sampling,
and a field with more inflow than visible exits may still be underfilled.
With both options enabled, excess density at the projected entry point
reduces the chance of accepting a replacement. For example, 50% excess
density normally sends half the candidates back to ordinary area spawning.
This also works when every visible inlet is crowded.

### Globe horizon buffer

Set `horizonBuffer: true` on a geographic visualiser to let particles enter
from up to five degrees behind the visible rim. The globe demo enables this
by default. The library leaves it off by default. The option only applies
during full globe projection.

Incoming particles use the existing particle budget and require valid velocity
data behind the horizon. They remain invisible until they cross the rim.
The renderer also recycles some outgoing particles early as their projected
area shrinks. Adaptive density adjusts the incoming rate when enabled.
Use `inflowSeeding` separately for the edges of a regional dataset.

### Geographic viewport buffer

Set `viewportBuffer: true` to recycle particles leaving the screen into an
upstream band in geographic mode (globe and Mercator). The globe demo enables
it by default. The library leaves it off by default.

The renderer samples incoming velocity along the screen edges and backtracks
a short distance, up to 5% of the viewport per side. It retains approaching
particles outside the screen until they enter, preserving their ages and the
total particle budget. Only valid field samples can supply the buffer.
Use `inflowSeeding` where the dataset itself ends and `horizonBuffer` where
the globe curves out of sight. Adaptive density adjusts the relative weights
of the viewport inlets. Strongly unbalanced flow can still leave gaps because
the supply depends on particles exiting the viewport.
