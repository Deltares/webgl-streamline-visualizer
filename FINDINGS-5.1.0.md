# Findings: 5.1.0 as a dependency for non-WMS wind fields

Checked on 31 October 2026 against the published `@deltares/webgl-streamline-visualizer@5.1.0` (identical to `origin/main` at `5.1.0`). The question was whether Tempo's forecast-specialist web app can use it to show wind particles over its MapLibre map. In Tempo, wind comes from its own API, not from FEWS WMS. The fields are `x_wind_10m` and `y_wind_10m` on a 0.25° lat/lon grid, decoded in a Web Worker.

Method: read the package's type declarations and `dist/` code; bundled a consumer with esbuild 0.25 (`--bundle --minify --format=esm`). Not yet run against real data.

## Verdict

The particle engine fits: GPU propagation on WebGL2, styles with a magnitude background, `setVelocityImage(image, false)` to change the field without resetting particles, and `setScaling` to follow pan and zoom. It runs where WebGPU is unavailable, which a WebGPU compute-shader version in Tempo would not. `WMSStreamlineLayer` is not usable without a FEWS WMS server.

Standalone use from the npm package is blocked by issue 1 below. Issues 2–4 make it heavier or harder to integrate than it needs to be.

## Issues

| # | Issue | Effect on consumers | Suggested fix |
|---|---|---|---|
| 1 | `VelocityImage` and `Colormap` are not exported from the package root, but `StreamlineVisualiser.setVelocityImage()` and `initialise()` require them. `exports` only maps `"."`, so `@deltares/webgl-streamline-visualizer/dist/utils/wms` cannot be imported either. The `vortex` example works around it with internal imports (`@/utils/wms`, `@/utils/colormap`) | **Standalone use is impossible** from npm. TypeScript cannot fake the types structurally, because both classes have private fields | Export `VelocityImage` and `Colormap` (and `Color`) from `src/index.ts` |
| 2 | Importing only `StreamlineVisualiser` bundles **522 KB minified, 195 KB gzipped**. That includes `geotiff` with its LERC, ZSTD, deflate (pako) and JPEG decoders. `vite-library.config.ts` marks only `maplibre-gl` external, so `geotiff` and `lodash-es` are inlined into one prebuilt file, although `package.json` also lists them as dependencies. Setting `"sideEffects": false` changes nothing (measured: 195,034 vs 195,042 bytes), because a bundler cannot split a single module | Consumers that bring their own velocity data pay for the WMS/GeoTIFF loader. MapLibre itself is tree-shaken correctly | Make `geotiff` and `lodash-es` external like `maplibre-gl`, and emit one module per source file (`output.preserveModules: true`), with `"sideEffects": false`. See issue 3 for the import that still pulls in `geotiff` |
| 3 | `visualiser.ts`, `render/propagator.ts` and `render/final.ts` import `VelocityImage` from `./utils/wms`. They use it only as a type, but the import is a value import, and `tsconfig.json` sets `verbatimModuleSyntax`, so it stays in the emitted JS. `wms.ts` imports `geotiff` and creates a worker pool at the top level (issue 17) | Even with issue 2 fixed, the visualiser's module graph reaches `geotiff`, and importing the visualiser starts the GeoTIFF workers | `import type { VelocityImage }` in those three files. Also move `VelocityImage` to its own module (e.g. `utils/velocity-image.ts`), so the class itself can be used without `wms.ts` |
| 4 | The viewport logic is private to `WMSStreamlineLayer`. That covers the MapLibre custom-layer plumbing, the bbox-to-`BoundingBoxScaling` mapping in `render()`, refetching the field after `moveend` (debounced), and resizing. Its only data source is `fetchWMSVelocityField` | A non-WMS consumer must copy about 150 lines of `layer.ts`, including the EPSG:3857 bbox and scaling math, and keep them in step with the library | Split it: a generic `StreamlineLayer` takes a velocity provider, `(bbox3857, width, height, signal) => Promise<VelocityImage>`, and handles the map plumbing. `WMSStreamlineLayer` becomes `StreamlineLayer` + a WMS provider |
| 5 | The data contract of `VelocityImage` is only implied by the GeoTIFF loader. Not documented: <br>• `uScale`/`vScale` are per *normalised* texel value (the loader passes `increment * 255`), not per byte; <br>• RGB vs RGBA is inferred from the array length; <br>• rows run north to south; <br>• the image covers the bbox in EPSG:3857; <br>• missing is R = G = 255 or A = 0 | A consumer building images by hand gets the speed wrong by a factor of 255, or the field upside down | Document the constructor (TSDoc on `VelocityImage`) and show a hand-built field in the README's standalone section. A static `VelocityImage.fromComponents(u: Float32Array, v: Float32Array, width, height)` that picks offset and scale and marks NaN as missing would remove the quantisation boilerplate from every consumer |
| 6 | `createSpriteTexture` uses `new Image()`, which does not exist in Web Workers. Everything else already works off the main thread (`OffscreenCanvas` for particle textures) | Sprite particles cannot run in a worker with an `OffscreenCanvas` | `fetch(spriteUrl)` → `createImageBitmap(blob, { resizeWidth, resizeHeight, resizeQuality })` works in both |
| 7 | No interpolation between time steps; each `setVelocityImage` replaces the field | Not a defect. A time slider (Tempo scrubs fractional lead times) has to blend u/v itself and push a new image per step | Optional: accept two images and a blend factor, mirroring the shader-side blend Tempo already uses for scalar fields |

## How Tempo would use it

A small MapLibre custom layer in Tempo (until issue 4 lands), on the main thread, using MapLibre's WebGL2 context:

- **Building the image:** Tempo's render worker (Rust/WASM) resamples the current lead time's `x_wind_10m`/`y_wind_10m` to the viewport in EPSG:3857 at about 512 px, blending neighbouring lead times when scrubbing. It quantises them to RG bytes and transfers the `Uint8Array` to the main thread.
- **Updates:** the main thread wraps it in a `VelocityImage` and calls `setVelocityImage(image, false)`. While the camera moves it calls `setScaling`; after `moveend` it requests a new image.
- **Styling:** for wind, `StreamlineStyle.LightParticlesOnMagnitude` draws the speed background with a `Colormap` built from Tempo's wind colour scale. Tempo's own GPU field layer is switched off for that variable.

Needed from the library for this: issue 1 (blocking). Wanted: issues 2–3 (bundle size), issue 5 (contract docs). Issue 4 would let Tempo drop its own copy of the layer plumbing.

## Further improvements

From reading the 5.1.0 source (`origin/main`). Sizes are measured as above. Performance effects are estimated from the code paths, not profiled. Numbering continues from the table above.

**Example screen** used for memory figures: a 2560 × 1440 CSS px map at device pixel ratio 2. Its drawing buffer is 5120 × 2880, so one RGBA8 texture of that size is 59 MB.

### Correctness, found on the way

| # | Issue | Effect | Suggested fix |
|---|---|---|---|
| 8 | GPU objects are replaced without `delete*`: <br>• velocity textures (`ParticlePropagator.setVelocityImage`, `FinalRenderer.setVelocityImage`); <br>• the colormap texture (`setColorMap`); <br>• both trail textures (`resetParticles`, `setDimensions`); <br>• the particle-shape texture (`updateOptions`); <br>• `previousFramebuffer` (`TextureRenderer.destruct` deletes only the current one) | WebGL frees them only when the JS wrapper is garbage-collected, which is late and unpredictable for GPU memory. The WMS layer resets particles on every `moveend`, so each pan replaces two trail textures (59 MB each on the example screen) and two velocity textures | Delete before replacing. Better: allocate once and reuse, with `texSubImage2D` when the size is unchanged and reallocation only on resize |
| 9 | `setDimensions` creates new trail textures but does not re-attach them to the `TextureRenderer` framebuffers; only `resetParticles` does | The WMS layer hides it, because it always resets after a resize. Standalone, `setDimensions()` + `setVelocityImage(image, false)` makes the fade pass write the old textures while the final pass reads the new, empty ones | Call `textureRenderer.resetParticleTextures(...)` in `setDimensions`, or go through `resetParticles` |

### Performance

| # | Suggestion | Why |
|---|---|---|
| 10 | **Stop repainting the whole map every frame.** `WMSStreamlineLayer.render()` calls `map.triggerRepaint()` each frame | MapLibre then redraws every layer (vector tiles, symbols, collision) at display refresh rate just to move particles, keeping the GPU and main thread busy while the layer is visible. Offer an overlay mode: an own canvas with its own `requestAnimationFrame` loop, following the map on `move`, so the map repaints only when the camera changes. Add an optional frame-rate cap (30 fps is plenty for particles) |
| 11 | **One fade pass per frame, done in place.** `renderFrame` runs a full-screen ping-pong copy (`TextureRenderer`) for *every* substep, up to 32 per frame. A slow frame means a larger `dt`, so more substeps and an even slower next frame | Propagation is cheap (transform feedback on N points); the fade pass reads and writes every pixel. Fading is a subtraction, so fade once with the summed amount, then propagate and draw all substeps into the same texture. Draw the fade as a full-screen quad with `blendEquation(FUNC_REVERSE_SUBTRACT)`, `blendFunc(ONE, ONE)` and colour `(0, 0, 0, fade)`. The result is `dst.a − fade`, clamped at 0 by the UNORM target: no texture read, no second trail texture, no swap. That halves trail memory too |
| 12 | **Trail resolution option.** Trails are drawn at the full drawing-buffer size | A `trailResolutionScale` (e.g. 0.5 at DPR ≥ 2) means 4× fewer pixels in the fade and final passes and 4× less memory (59 → 15 MB per texture on the example screen). Soft trails hide the difference |
| 13 | **Read particle state as instanced attributes.** `ParticleRenderer.render` copies both transform-feedback buffers into RGBA32F/R32F textures (`PIXEL_UNPACK_BUFFER` + `texSubImage2D`) on every substep. The sprite renderer copies them again. `render.vert.glsl` then `texelFetch`es them | Binding the same buffers as instanced vertex attributes (`vertexAttribDivisor(location, 1)`) removes the copies, both float textures, and the `gl_InstanceID → texel` index maths |
| 14 | **Clear, don't upload zeros.** `createZeroTexture` allocates `width × height × 4` bytes on the CPU (59 MB on the example screen) and uploads them, on every reset, i.e. every pan in the WMS layer | `texStorage2D`, then `clear` through the framebuffer: no CPU allocation, no upload |
| 15 | **Upload the velocity image once.** `setVelocityImage` uploads it twice: the propagator and the final renderer each call `toTexture` | Create one texture in the visualiser and pass it to both: half the uploads and half the texture memory |
| 16 | **Bilinear velocity sampling.** The propagator samples `NEAREST` because linear filtering would blend the R = G = 255 missing marker | Use alpha as the mask (already supported: A = 0 is missing) with `LINEAR` filtering, testing `a < 0.5`. Particles then move smoothly inside a cell at high zoom, and the magnitude background isn't blocky when the image is coarser than the screen (`downsampleFactorWMS > 1`) |
| 17 | **No eager GeoTIFF worker pool.** `const pool = new GeoTIFF.Pool()` at the top of `utils/wms.ts` runs at import and starts `navigator.hardwareConcurrency` workers from blob URLs (12 on an M2 Pro), even in apps that never load a GeoTIFF | That costs memory and start-up time for every consumer. A CSP without `worker-src blob:` blocks it, and inside a worker it nests workers. For an 8-bit, viewport-sized image, posting to the pool likely costs more than decoding inline. Create it lazily on first use with 1–2 workers, or decode on the calling thread |

### Fewer data transformations

The FEWS path today:

1. The server holds a float field.
2. It quantises it to 8-bit RG and stores offset and scale in `ModelTiepoint`/`ModelPixelScale`.
3. It encodes a GeoTIFF.
4. In the browser, geotiff.js parses and decompresses it in a pool worker.
5. The result is a `Uint8Array`, which `VelocityImage` keeps as a CPU copy.
6. Two texture uploads.

All of this repeats on every pan, together with a particle reset.

| # | Suggestion | Why |
|---|---|---|
| 18 | **Accept float components.** E.g. `VelocityImage.fromComponents(u: Float32Array, v: Float32Array, width, height)`, uploaded as RGBA16F with alpha as the mask (RGBA16F is filterable in WebGL2 core, without an extension). Keep 8-bit RG as the compact option | No quantisation, no offset/scale, and no factor-255 trap (issue 5). It is the natural input for consumers that compute or decode fields themselves (WASM, model output, test fields like `vortex.ts`) |
| 19 | **Accept `TexImageSource`** (`ImageBitmap`, `ImageData`, `OffscreenCanvas`); `createTexture` already handles `ImageBitmap`. Don't keep the CPU copy after upload | A PNG velocity image then decodes natively and off-thread (`createImageBitmap(blob)`) and goes straight to the GPU, with no geotiff and no JS array. On the FEWS side: if the WMS could serve the RG image as PNG, with offset and scale in the JSON `GetLegendGraphic` response (already fetched) or in headers, geotiff could go entirely |
| 20 | **Native-grid input, projection in the shader.** Today the velocity image must cover the current viewport, as an EPSG:3857 bounding box at canvas size. Instead, accept a field on its own grid (regular lon/lat with bounds, or EPSG:3857 bounds), uploaded once per time step. The shaders then map clip space → Web Mercator → lon/lat → grid texture coordinates, using a view uniform (centre, zoom, size, as MapLibre provides) | Pan and zoom become a uniform update instead of a server round trip: no debounce, no particle reset, no stretched edges during the move. Tempo's GPU map layer does this for scalar fields (inverse Web Mercator per pixel, bilinear sampling in the shader). Web Mercator is conformal, so east/north components keep their direction; only the speed scale varies with latitude. A smaller step for the WMS layer: request the image with an overscan margin (e.g. 25 %), so pans stay covered until the refetch |
| 21 | **Time interpolation on the GPU** (was issue 7): two velocity textures and a blend factor in both shaders | A time slider or animation between steps costs a uniform, not a fetch and upload. Combined with 20, a whole forecast can be uploaded once and scrubbed |
| 22 | **Accept a `WebGLTexture`** created in the same context | Apps that already hold the field on the GPU (in MapLibre's context or their own layer) skip the CPU round trip |

### Build size

Issues 2 and 3 cover externals, `preserveModules` and the type-only imports. Measured: bundling just `StreamlineVisualiser` and `Colormap` from the 5.1.0 source, with geotiff and MapLibre out, gives **42 KB minified, 10 KB gzipped**, against 195 KB gzipped from the published package. That is the size available to consumers who bring their own data.

| # | Suggestion | Why |
|---|---|---|
| 23 | **Subpath entry points:** <br>• `.`: core (`StreamlineVisualiser`, `VelocityImage`, `Colormap`, styles), with no MapLibre and no geotiff; <br>• `./maplibre`: the generic `StreamlineLayer` (issue 4); <br>• `./wms`: FEWS (`WMSStreamlineLayer`, fetchers) | Each consumer pays only for what it imports. `geotiff` is reached only from `./wms` and could become an optional peer dependency, and `maplibre-gl` one for `./maplibre` |
| 24 | **Load geotiff on demand:** `await import('geotiff')` inside `fetchGeoTiffVelocityField` | Even `./wms` users then load it on the first TIFF fetch, not on page load |
| 25 | **Drop `lodash-es` and `tslib`.** `lodash-es` is only used for one `debounce`. `tslib` is never referenced by `dist/` (grep finds 0 occurrences) | Fewer installs, and no accidental `lodash-es` duplication in apps that use another version |
| 26 | **A size check in CI**, e.g. a script that bundles `import { StreamlineVisualiser } from '…'` with esbuild and fails above a budget (say 15 KB gzipped for the core) | Keeps 2, 3 and 23–25 from regressing. This is the measurement used here |

### Suggested order

1. **Exports and correctness:** issue 1 (unblocks consumers), and 8 and 9 (leaks and the resize bug).
2. **Cheap, contained wins:** 3 (the type-only imports), 14 and 15, 17 (lazy pool), 25, then 11 (single in-place fade).
3. **Build:** 2 + 23 + 26 together.
4. **API features:** 18 and 19 (float and image-source input), then 20 and 21. These change how data flows and pay off most for animated or scrubbed fields.
5. **Map integration:** 10 (overlay mode), together with issue 4.
