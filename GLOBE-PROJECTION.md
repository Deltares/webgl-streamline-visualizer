# Globe projection: implementation instructions

How to make the visualiser work with MapLibre's globe projection. First written on 1 November 2026 and last revised on 5 November 2026, against `5.1.1` and MapLibre GL JS 6.16. Steps 1 (#94), 2 (#95) and 3 are built; nothing after them has been built or run yet. The MapLibre API details were checked against its type declarations and shader sources. Tracked in issue #93.

## Consumers and their data

| Consumer | Data | Grid | Delivery |
|---|---|---|---|
| Tempo, wind (IFS) | `x_wind_10m`/`y_wind_10m` (eastward/northward wind) | Regular lat/lon, 0.25°, 281 × 169 (Europe) | Native tiles, assembled in WASM (see below) |
| Tempo, waves (SWAN DCSM) | `x_sea_surface_wave`/`y_sea_surface_wave` | Regular lat/lon, 0.05° × 0.0333°, 421 × 481 | Same |
| Tempo, waves (SWAN Kuststrook) | Same | Curvilinear, 991 × 310, cell centres 33 m to 2.6 km apart (median 430 m), 57 % of cells without coordinates; drawn nested inside DCSM | Same |
| FEWS WMS | `GetMap` with `format=image/tiff&convertVectortoRG=true` | Any model grid (curvilinear, rotated, unstructured); FEWS resamples it on the server to the requested bbox and size | One GeoTIFF per request (see 12) |

Model grids in general are curvilinear, rotated or unstructured, not regular lon/lat.

**How Tempo delivers and holds its data** (from the Tempo agent, 3 November 2026; Tempo commit `b2a3f6b`):

- **Chunks.** Arrow IPC files with ZSTD-compressed buffers. Each chunk holds one variable, one 256 × 256 tile of native columns and rows (no overlap, partial tiles at the east and south edges) and 8 lead times. Values are float32 in physical units; missing values (land, dry cells, outside a curvilinear domain, past the grid edge) are NaN. Chunks are immutable, served by content hash and HTTP-cached.
- **Selection.** A query plan (`POST /v1/query-plans`) returns the chunk URLs and grid metadata. The map always asks for the whole world and so takes every tile and every lead time of a run. There are **no pyramids**, and none are planned.
- **Grid geometry.**
  - Regular: `nx`, `ny`, `x0`, `y0`, `dx`, `dy`. `(x0, y0)` is the centre of cell (0, 0), and `dy` is negative because rows run north to south.
  - Curvilinear: the cell centres come once per grid as an Arrow chunk with one row per cell (row-major), `lon` and `lat` in float32 degrees (WGS84, implicitly), and NaN where a cell has no coordinates.
- **Components** are true east and north for all three models, so nothing needs rotating. The wave vectors are derived when the data is loaded into Tempo, from the wave direction and the deep-water crest speed `g·T/2π`.
- **GPU.** WASM assembles each field per lead time in native order. Scalar fields go to the GPU as one `R32F` texture per lead time, with `-3e38` as the missing value instead of NaN, because GPUs may flush NaNs. `FieldLayer` owns these textures and does not expose them. Vector fields are not on the GPU at all: WASM keeps `u` and `v` as float32 arrays and builds an `RGBA8` viewport image for this library on every viewport request (`crates/tempo-wasm/src/wind.rs`, `velocity_image`). That is the only resampling of the data in Tempo, and geographic mode removes the need for it.

Tempo draws the fields as MapLibre custom layers, below the style's labels.

## Why the current design fails on a globe

The visualiser works in **screen space**. Every stage assumes that the velocity image is an axis-aligned rectangle in Web Mercator and that the screen is a scaled and shifted view of it:

| Stage | Assumption | On a globe |
|---|---|---|
| Velocity image | Covers the viewport's EPSG:3857 bbox; refetched after `moveend` | The view is not a Mercator rectangle; there is sky around the globe, and a horizon |
| Propagation (`particle.vert.glsl`) | Positions and velocities in the image's clip space; `u_aspect_ratio` corrects x | East and north turn and shrink across the screen; there is no single linear map from field to screen |
| Camera motion (`setScaling`) | Pan and zoom are a scale and offset of the image's bbox (`u_bbox_scale`, `u_bbox_offset`) | Rotating the globe is not a scale and offset |
| Trails and composite (`fade`, `final`) | Trail texture and magnitude background are drawn as a full-screen quad | The background must follow the sphere and stop at the horizon |

Patching screen space for the globe means rebuilding a per-pixel velocity image after every camera move, including the projection's Jacobian, and pausing while the map moves. Instead, add a **geographic mode**: particles live on the sphere, and MapLibre projects them.

## Design

### 1. A geographic mode next to the screen mode

- Geographic mode is a separate class, `GeographicStreamlineVisualiser`, next to `StreamlineVisualiser`, rather than a `space` option on it. The two share the options type, the fade pass, the particle buffers and the particle textures; the propagation, particle and final programs are geographic versions. A separate class keeps screen mode, `WMSStreamlineLayer` and all current examples unchanged, without branches in every method.
- Add a `GeographicStreamlineLayer` (a MapLibre `CustomLayerInterface`, `renderingMode: '2d'`) that drives it. Keep it separate from `WMSStreamlineLayer`: it does not fetch one image per viewport (see 2).
- Geographic mode works in Mercator too, so it is not globe-only. With chunked sources (2.4) it also covers what screen mode does today; whether it should replace screen mode is an open question (see the end).

### 2. Velocity fields: a native texture and a coordinate map

The shaders never see the model grid directly. A field is described by:

- **Values:** one or more textures holding the two components, in the order the source delivers them.
- **A coordinate map:** from a particle's lon/lat to a fractional texel position `(column, row)` in those values, plus a validity flag.
- **Decoding:** how a texel becomes `(east, north)` in m/s.

Sampling is the same for every kind of field: map lon/lat to `(column, row)`, read the four neighbouring texels with `texelFetch`, decode them, and interpolate.

#### 2.1 Components and decoding

- **Components are true east (`u`) and north (`v`)** in physical units. Sources that deliver grid-relative components rotate them first:
  - rotated-pole grids give `u` and `v` along the rotated axes;
  - curvilinear grids give them along the grid lines, which needs a per-cell angle;
  - models in a projected coordinate system (RD New, UTM) give `x` and `y`, which differ from east and north by the meridian convergence, up to a few degrees.

  Rotate in double precision on the CPU when the data is decoded, or supply a per-cell angle texture. Each case needs an acceptance test (see Acceptance). Tempo's components are already east and north (see the consumer table), so this concerns FEWS (12) and future sources.
- **Two value formats:**
  - `RG8` with a linear offset and scale per component, as FEWS delivers it, with R = G = 255 as the missing value;
  - `RG32F` (or `RG16F`) in physical units. Uploads replace NaN with `-3e38` as the missing value, as Tempo's `FieldLayer` does, because GPUs may flush NaNs. The shader treats any component below `-1e38` as missing.
- **8-bit quantisation stays acceptable for wind.** ±25 m/s in 256 steps is 0.2 m/s, which is invisible in particle motion. For coastal currents, check the step size against the speed range of the chunk; offsets and scales are per chunk (2.4), so a calm chunk gets fine steps.

#### 2.2 Missing-aware bilinear sampling

A position is missing if its **nearest** cell is missing or outside the grid. Otherwise, read the four neighbours, drop the missing ones and renormalise the weights. The nearest cell always has a weight of at least 1/4, so the weights never sum to zero. The mask then follows cell edges exactly, as in the source, instead of shrinking each missing area by up to a cell. The field also ends at the outer cell edges.

Implemented in `src/shaders/sample_velocity.glsl`, with the same logic on the CPU in `RegularVelocityChunk.sample`.

Today's texture is `NEAREST`. That is fine for a viewport-sized image, but a 0.25° field seen at zoom 8 would move particles in visible blocks. Hardware `LINEAR` filtering would blend the missing sentinel into valid cells at the domain edge, and it cannot decode per-chunk offsets and scales.

This sampling is a GLSL include shared by the propagation shader and the composite (9).

#### 2.3 Kinds of coordinate map

**Regular grids** (Tempo IFS and DCSM, FEWS tiles). The map is affine in some coordinate system:

- in lon/lat for a lat/lon grid, with Tempo's cell-centre convention: `column = (lon − x0) / dx`, `row = (lat − y0) / dy`, where `(x0, y0)` is the centre of cell (0, 0) and `dy` is negative for rows that run north to south. It wraps in longitude when `nx · dx = 360`;
- in Web Mercator for EPSG:3857 tiles (`column = (to_mercator(p).x − x0) / dx`), using the `to_mercator` function from 3.

No texture is needed: the map is a uniform per chunk.

**Curvilinear grids** (Tempo Kuststrook). The values stay in native row and column order, so no values are resampled. Tempo has `u` and `v` as float32 arrays in native order already. It passes them, and the cell-centre lon/lat arrays, to the visualiser, which uploads them as an `RG32F` value texture and an `RG32F` corner texture. Sampling a texture Tempo uploaded itself (issue #80) is not needed for this: Tempo has no vector textures on the GPU. The map from lon/lat to `(column, row)` is built on the GPU:

- **Lookup texture.** Draw the cell-centre mesh into a regular lon/lat `RG32F` texture. The mesh's vertices are the cell centres, each carrying its `(column, row)`, and each quad of four neighbouring centres is two triangles. Quads with a corner without coordinates (NaN, 57 % of Kuststrook's cells) are left out. Each texel then holds the interpolated `(column, row)`; alpha is the coverage mask, which follows the mesh edge and so the land boundary.
- **Build it once per grid.** The grid does not change between lead times or camera moves. Only the value texture changes with the lead time.
- **Exact inversion.** The lookup texture interpolates linearly over the triangle split, as Tempo's field shader does now. Tempo's API and hover lookups invert each quad's bilinear map (`tempo_grid::CurvilinearGrid` in `crates/tempo-grid/src/curvilinear.rs`: a bucket lookup, then inverse bilinear within the four surrounding cell centres). The particles can match that: use the lookup texture's `(column, row)` as the seed, fetch the quad's four corners from the corner texture, and take 2–3 Newton steps in lon/lat. If the fractions leave [0, 1], step to the neighbouring quad and repeat, up to a fixed number of steps. Per particle this costs little (thousands of particles, not millions of fragments).
- **Implemented in** `src/geographic/curvilinear-velocity-field.ts` (CPU, a port of Tempo's lookup), `curvilinear-lookup.ts` and `src/shaders/sample_curvilinear.glsl`. Three things changed from this plan once it ran against the real grid:
  - **Seeds near edges.** Lines and points are drawn before the triangles, and the result is grown by two texels, because quads smaller than a texel can miss every texel centre, and so can a strip along the domain's edge. Grown texels are stored as `-1 - (column, row)`; only the Newton steps decide whether a position is inside.
  - **Walks jump, and retry.** Fractions outside 0..1 say how many quads away a position is, so a walk step jumps that far (up to 16). A walk that hits a quad without coordinates is retried from eight seeds two texels away: without this, 0.23 % of the points in small cells were lost along the coast. It only costs extra where the first walk fails.
  - **The composite skips the inversion.** It runs for every fragment and only colours the background, so `sample_field_coarse` reads `(column, row)` from the lookup texture, interpolated between texels. That is the triangle split Tempo's field shader uses. Grown texels count as missing there, which cuts off the domain.
- **Resolution.** Kuststrook spans 6.4° × 3.5° (about 440 km × 390 km). A lookup texel the size of its smallest cells (33 m) would need more than 13 000 texels per side, which is far too large. With the Newton step and the neighbour walk, the lookup texture only has to land within a few cells of the right one. Start with 2048 × 2048 (about 220 m × 190 m per texel, 32 MB), allow up to 8 walk steps, and measure how often a sample fails to converge. If it does, tile the lookup texture finer where the cells are small, or keep each particle's current cell in its state (an extra transform feedback output), since particles move less than a cell per frame.

**Unstructured grids.** There is no `(column, row)`. Draw the mesh into regular tiles of values on the GPU instead, which turns it into a regular tiled source:

- a worker prepares each chunk on the CPU: decode, convert coordinates to lon/lat in double precision, rotate components to east/north, move cell-centred or edge-normal values to the nodes, split polygons into triangles, and split triangles that cross the antimeridian;
- the GPU draws the triangles into `RG16F` tiles (needs `EXT_color_buffer_float`), with vertices relative to the tile origin for precision.

FEWS already does this resampling on the server (12), so this is only needed for sources that deliver unstructured meshes to the browser. It is not part of the first steps.

#### 2.4 Chunks and pyramids

Sources deliver the field in chunks, and for large domains in several resolutions. The visualiser holds a set of resident chunks:

- **Storage.** A `TEXTURE_2D_ARRAY` of fixed-size value chunks (for regular sources), and a **chunk table**: a small `RGBA32F` texture with one row per resident chunk, holding the chunk's coordinate map (origin and cell size), its decoding (offset and scale per component) and its array layer.
- **Finding a particle's chunk.** An indirection texture over the tile grid of the current level, restricted to the visible tiles, stores the chunk id of each tile, or −1. Particles outside it are off screen and are respawned anyway (6).
- **Halo.** Each chunk overlaps its neighbours by one cell, so the four-neighbour sampling never crosses a chunk edge.
- **Level selection.** Choose the level whose cell size is closest to 2–4 screen pixels, using `metresPerPixel` from 5. Velocity does not need full screen resolution; today's `downsampleFactorWMS` does the same. While a finer chunk loads, the indirection texture points to the coarser resident chunk that covers the tile.
- **Residency.** The source fetches the missing visible chunks after each camera change, keeps a bounded LRU cache, and aborts requests that are no longer visible. Particles keep their lon/lat across level changes and pans, so nothing is reset.
- **A single field** is the trivial case: one chunk, one level.

**Tempo does not need this now.** Its map fetches every tile of a run, and WASM assembles each field per lead time over the whole grid. Its grids are small (at most 991 × 310), and there are no pyramids. So each Tempo field is one chunk, at one level. Chunks, levels and residency are needed for FEWS (12), and for Tempo only if it later adds larger grids or pyramids.

#### 2.5 Nested fields

Tempo draws SWAN Kuststrook nested in DCSM: Kuststrook wherever it has values, DCSM elsewhere. The particles should follow the same rule, so that wave crests move with Kuststrook's detail near the coast. Today they still come from DCSM's velocity image alone.

- A source can supply several fields in priority order. Sampling tries the first field, and falls back to the next where the first is missing, which includes outside its coverage mask.
- Two fields cost two lookups per particle where the inner one is missing. That is cheap.
- At most two fields for now (`MAX_NESTED_FIELDS`): GLSL cannot index samplers dynamically, so `sample_field.glsl` spells out each slot.
- The spawn table's validity (6) is the union of the fields' coverage.
- The composite (9) and the background are Tempo's: it already draws the nested field.

The same mechanism covers FEWS layers that combine a regional and a local model, if that is ever needed.

### 3. Particle state is lon/lat; advection is on the sphere

- **Particle data** stays a `vec4`: longitude and latitude in radians, plus the last sampled velocity (east, north) in clip units per second after the speed curve, as in screen mode. It is scaled to metres when the particle moves (5), so zoom changes take effect at once. The transform feedback layout and the ping-pong buffers stay as they are.
- **Advect in lon/lat, with the explicit midpoint method** (`src/shaders/sphere.glsl`, `geo_particle.vert.glsl`): `Δlon = v_e·dt / (R cos φ)`, `Δlat = v_n·dt / R`, then wrap the longitude.
  - *Changed from the first plan,* which advected on the unit sphere. Converting a position to a unit vector and back costs the accuracy of the GPU's `sin` and `cos` in every step: in a test, latitude drifted by 0.05 rad over 1000 steps, and speed was off by ±2 %. At high zoom a step is as small as that error on real GPUs too. The unit sphere's advantage, no singularity at the poles, does not matter here: particles stay within Web Mercator's ±85.05°.
  - The midpoint method samples the field twice per step. Euler steps would drift off curved streamlines by about (step)² / 2 · tan φ per step.
  - Unit vectors are still used where interpolation needs them: in the spawn table (6).

- **Projection input.** MapLibre's `projectTile` takes Web Mercator in 0..1 (see 4). Convert at the point of use, and clamp latitude to ±85.0511°, the limit of Web Mercator. Particles beyond it are respawned.

```glsl
vec2 to_mercator(vec2 p) {
    float lat = clamp(p.y, -1.4844222, 1.4844222);
    return vec2(p.x / (2.0 * PI) + 0.5, 0.5 - log(tan(0.25 * PI + 0.5 * lat)) / (2.0 * PI));
}
```

### 4. Projection comes from MapLibre

MapLibre gives every custom layer what it needs to project like its own layers, in globe, in Mercator, and in the transition between them. The `globe` preset morphs into Mercator between zoom 11 and 12.

- **Inputs.** `render(gl, options)` receives `options.shaderData` (`vertexShaderPrelude`, `define`, `variantName`) and `options.defaultProjectionData`. With these, `projectTile(vec2 mercator)` in a vertex shader returns a clip position. On the globe, that position is already clipped at the horizon: `globeComputeClippingZ` puts the far side beyond the far plane.
- **Shader assembly.** Geographic vertex shaders are written without a `#version` line and assembled as `#version 300 es`, then the prelude, then the define, then the body. Fragment shaders are unchanged.
- **Variant cache.** `variantName` changes with the projection, so compile each program once per variant and cache it under that name. `ShaderProgram.link()` is already asynchronous: skip drawing until the new variant has linked, and don't block the frame.
- **Uniforms.** On every draw, set the `u_projection_*` uniforms the prelude declares, from `defaultProjectionData`:
  - `u_projection_matrix` from `mainMatrix`;
  - `u_projection_fallback_matrix` from `fallbackMatrix`;
  - `u_projection_tile_mercator_coords` from `tileMercatorCoords`;
  - `u_projection_clipping_plane` from `clippingPlane`;
  - `u_projection_transition` from `projectionTransition`.

  MapLibre's example "Add a custom layer with tiles to a globe" does exactly this.
- **Name collisions.** Check that the library's uniforms and functions don't collide with the prelude's. The prelude also declares an `out float v_projection_tile_x`; transform feedback ignores it, because only the listed varyings are captured.
- **Programs that need the prelude:** propagation (for the visibility test in 6), particle and sprite rendering (7), the final composite (9), the trail warp (8), and drawing the curvilinear lookup texture and unstructured tiles (2.3) when they are drawn in projected space. The lookup texture is drawn in lon/lat, so it does not need the prelude.

### 5. Speed is in screen pixels, as today

Today `speedFactor` converts physical speed to clip units per second, so particles move at the same screen speed at every zoom. Geographic mode keeps that meaning, so existing option values look the same.

- **Each frame,** the layer measures the scale at the view centre in a way that works in any projection: `metresPerPixel = distance(unproject(cx − 0.5, cy), unproject(cx + 0.5, cy)) / devicePixelRatio`, using the haversine distance.
- **Displacement.** A compressed speed `s` (after the speed curve, as now) moves a particle `s · speedFactor · (height / 2) · metresPerPixel` metres per second. Here `height / 2` turns clip units into pixels.
- **Time step.** `computeMinimumTimeStep` uses the same scale: the largest allowed step is the longest trail segment (see `maxDisplacement`), times `metresPerPixel` metres. This limits the length at the scale of the view centre; where the map shows a larger scale, such as at high latitudes in Mercator or near a pitched camera, segments are longer on screen.
- **Limit.** On the globe, the scale changes towards the horizon, so particles there move more slowly on screen. That is correct perspective, and it is accepted.

### 6. Spawning and respawning follow the screen

Particles must spawn uniformly **on screen**, as they do now, but at geographic positions. Spawning uniformly in lon/lat would bunch particles at high latitudes in Mercator, and spawn them behind the globe.

- **Spawn table.** The layer builds a small table that maps the screen to the sphere: a 32 × 32 grid over the viewport, uploaded as an `RGBA32F` texture. Each cell stores the unit-sphere position of `map.unproject(cell centre)` and a spawn probability: 0 where nothing may spawn, 1 otherwise, and 1 / n where a location shows in n world copies in Mercator, since particles are drawn in every copy (without this, longitudes visible twice got twice the particles). A cell is valid if:
  - `map.project` of that location lands back within one pixel, which rejects sky and space around the globe;
  - the location has data: it lies in a resident chunk, and inside the coverage mask where the source has one (the wet area of a coastal model, not its bounding box).
- **Rebuild it** when the camera has changed, i.e. when `mainMatrix` differs from the previous frame's, and when the field changes: 1024 unprojects and projects. Measured at about 2 ms on an Apple M2 Pro, so while the camera moves it is rebuilt every other frame, and always once the camera stops.
- **Spawn.** Pick a random screen position. Interpolate the four surrounding cells as unit vectors, normalise, and convert to lon/lat. Interpolating unit vectors keeps the antimeridian and the poles correct. In the outer half-cells, extrapolate from the outer cells instead of clamping: clamping put all particles of those half-cells on the outer cell centres, which showed as lines of particles in the other world copy. Accept the spawn with the smallest probability of the four cells. If it is not accepted, try again, up to four times. If all tries fail, the particle stays dormant with zero velocity and is retried next frame with a random age, which the current respawn rule already does.
- **Respawn rules.** Keep the current ones: too old, or zero velocity (which includes missing data). Replace "outside clip space" with a projected test, so particles that move behind the horizon or off screen are respawned:

```glsl
vec4 clip = projectTile(to_mercator(position));
bool visible = clip.w > 0.0 && all(lessThanEqual(abs(clip.xyz), vec3(clip.w)));
```

- **Small domains.** When the field covers a small part of the view (a coastal model on a whole-globe view), most cells are invalid and most spawn tries fail. Optimisation, if needed: build the table over the screen bounding box of the domain's projected outline, clipped to the viewport, instead of the whole viewport. The validity test above is coarse (32 × 32); a particle that spawns on land in a cell with partial coverage samples missing data and respawns next frame.

### 7. Particles are drawn with `projectTile`

The particle and sprite programs draw instanced quads into the trail texture, as now. Their centres and orientation now come from the projection:

```glsl
vec4 centre = projectTile(to_mercator(position));
// A point a few pixels ahead, from Mercator's exact derivative (see 3 on sin and cos).
vec4 ahead = projectTile(to_mercator(position) + mercator_rate(position, normalize(velocity)) * distance);
vec2 direction = normalize(ahead.xy / ahead.w - centre.xy / centre.w); // screen direction, for rotation
// Extrude the quad in pixels, constant on screen:
gl_Position = centre + vec4(corner_px * 2.0 / u_viewport_px * centre.w, 0.0, 0.0);
```

- `u_bbox_scale` and `u_bbox_offset` have no role in geographic mode.
- The aspect ratio correction moves into `u_viewport_px`.
- The trail texture and the fade pass are unchanged and stay screen-sized: the size of the drawing buffer.

### 8. Trails when the camera moves

Trails are a screen-space texture that fades over about a second. While the camera is still, nothing changes. When it moves, the old trails are in the wrong place. Do this in two steps:

1. **Phase 1: clear on camera change.** In a frame where `mainMatrix` changed, clear the trail texture before drawing particles. The particles themselves stay attached to the map, because they are geographic, so only their tails disappear during a drag and regrow within `maxAge` after it ends. Ship this first.
2. **Phase 2: warp the trails.** Keep the previous frame's trail texture, and move it with the camera:
   - Use two trail textures, ping-ponged.
   - A mesh over the field's domain (the one from 9) is drawn into the new trail texture with the current projection. Its texture coordinate is the same vertex's clip position under the **previous** camera, divided by `w` in the fragment shader.
   - To get those previous positions, run a point pass over the mesh's vertex buffer each frame with `RASTERIZER_DISCARD` and capture `gl_Position` with transform feedback. Use `drawArrays`, because transform feedback cannot capture indexed draws. The next frame's warp reads that buffer as an attribute.
   - Areas that come over the horizon have no history and stay empty.

   Then fade and draw particles as usual.

Considered and rejected: trails as geometry, drawing each particle's last N positions as strips with `projectTile`. It is exact under any camera motion, but it changes the look and every `StreamlineStyle`. It also needs a history ring buffer and special cases for respawns.

### 9. The composite is a mesh over the domain

The final pass can no longer be a full-screen quad.

- **Mesh.** Draw a mesh that covers the field's bounds, in Web Mercator, and project it with `projectTile` (`src/geographic/domain-mesh.ts`). It is built by the library rather than with MapLibre's `createTileMesh`, so the visualiser does not depend on MapLibre. Rows are evenly spaced in latitude, so latitude interpolates linearly and the fragment shader gets lon/lat as a varying. For a curvilinear field, draw its own cell-centre mesh instead, as Tempo's field layer does.
- **Granularity.** Fine enough that the edges follow the sphere: about one quad per 2° of span, capped at 128.
- **Poles.** When the domain reaches ±85.05°, a row of pole vertices extends it to the pole, with MapLibre's convention for `projectTile(pos, rawPos)`: raw y below −32767.5 is the north pole, above 32766.5 the south pole. On the globe this fills the polar caps; in Mercator, `projectTile` clips those triangles. No particles spawn beyond ±85.05°, so the caps show the background only.
- **Fragment shader.**
  - Interpolate the Mercator position as a varying, and convert it to lat/lon per fragment: `lat = atan(sinh(π (1 − 2y)))`.
  - Sample the field as in 2.2, and compute the speed and the colour-map lookup as now.
  - Read the trail alpha at `texelFetch(trail, ivec2(gl_FragCoord.xy), 0)`.

  The four `StreamlineStyle`s then work unchanged.
- **Without a background.** When the consumer already draws the magnitude field (Tempo's field layers do), use `StreamlineStyle.ParticlesOnly` (new, also in screen mode): trails in `particleColor` on a transparent background. The colour comes from the option, because additive blending saturates the trail texture's colour within a few substeps. The mesh is still needed so that trails stop at the domain edge and the horizon.
- **World copies.** In Mercator with `renderWorldCopies`, draw the composite and the particle pass once per visible copy, with the Mercator x shifted by ±1. This is the geographic counterpart of `renderCopy`.

### 10. GL state

MapLibre and the layer share one context. Every geographic pass sets everything it relies on, and assumes nothing that MapLibre may have left behind:

- program and vertex array;
- textures and units;
- framebuffer and viewport: the trail framebuffer is drawing-buffer sized, and the default framebuffer's viewport must be restored afterwards;
- blend equation and function;
- depth test, stencil test and face culling: all off;
- transform feedback bindings and `RASTERIZER_DISCARD`.

This also applies to the passes that draw lookup textures and unstructured tiles (2.3).

### 11. Precision at high zoom

Float32 lon/lat in radians resolves about 1.5 m at the antimeridian. One pixel is about 1.2 m at zoom 16, so particles jitter from about zoom 15. That matters only in Mercator (the globe ends at zoom 12), and only for small, detailed domains. Rivers and estuaries are such domains and are viewed beyond zoom 14, and pyramids are only worth building if users zoom in that far, so expect to need this.

- **Fix:** store positions relative to a local origin, and use `options.getProjectionData({ tileID })` for a tile that contains it. Then `projectTile` takes tile-local coordinates (0..8192), computed from the small relative offsets plus a uniform origin computed in double precision on the CPU. A chunk's origin (2.4) is a natural choice.
- The same applies to the vertices of curvilinear meshes and unstructured tiles (2.3). Mercator in float32 resolves about 2.4 m at the scale of the world, which is fine for cells of 33 m or more, but subtract a local origin before solving anything per quad.
- Not needed for wind at weather scales; do it as a separate step (step 5).

### 12. FEWS WMS GeoTIFF

What `fetchGeoTiffVelocityField` receives today (see `src/utils/wms.ts`):

- **Request.** `GetMap`, WMS 1.3, `crs=EPSG:3857`, the viewport's bbox, a size of viewport pixels divided by `downsampleFactorWMS`, `format=image/tiff&convertVectortoRG=true`, plus `time`, `elevation`, `style`, `useDisplayUnits`, `useLastValue` and the ensemble member.
- **Image.** Unsigned 8-bit RGB, or RGBA with unassociated alpha: R = U, G = V.
- **Decoding.** `ModelTiepoint` and `ModelPixelScale` do not georeference the image. They carry the velocity offsets and per-byte scales of the two components. The image has no spatial georeferencing at all: its position is the requested bbox.
- **Missing values.** Alpha 0 or `GDAL_NODATA` in either band; the loader rewrites both to the R = G = 255 sentinel.
- **Resampling.** FEWS resamples the model grid (curvilinear, rotated or unstructured) to the requested grid on the server. It cannot handle a bbox wider than one earth, and it does not honour a size whose aspect ratio does not match the bbox.

How it fits geographic mode:

- **FEWS is a regular tiled source (2.3, 2.4).** A `GetMap` can return any bbox at any size, so it can serve a pyramid without anything new on the server: request a fixed grid of tiles per level instead of one viewport image.
- **Use EPSG:3857 tiles aligned with the XYZ tile grid.** FEWS already serves EPSG:3857 for this library, so this needs nothing new from the server, and:
  - square tiles with a square size never hit the aspect-ratio problem, and never exceed one earth;
  - the bbox of a tile is fixed, so requests repeat exactly and can be cached by the browser, a proxy and FEWS itself;
  - the coordinate map is affine in Mercator (2.3);
  - EPSG:3857 is conformal, so U and V point east and north if FEWS delivers them along the map axes.

  The cost is that latitudes beyond ±85.05° are not covered, which is acceptable for FEWS domains. EPSG:4326 tiles would also work, but WMS 1.3 orders the bbox of EPSG:4326 as lat, lon, which is a common source of bugs, and whether FEWS supports it for `convertVectortoRG` needs checking.
- **Tile size and halo.** Request 256 × 256 tiles with a halo of one pixel: a bbox enlarged by one pixel's width on each side, and a size of 258 × 258. At zoom `z`, a pixel of a 256-pixel tile is `2π · 6378137 / (256 · 2^z)` metres.
- **Level.** Choose `z` so that one tile pixel covers 2–4 screen pixels, as `downsampleFactorWMS` does today (2.4).
- **Decoding per tile.** Each GeoTIFF has its own offsets and scales. Put them in the chunk table, and decode in the shader before interpolating, so that neighbouring tiles with different scales still blend correctly.
- **Requests.** A view needs a few to a dozen tiles instead of one image, but pans reuse cached tiles, and requests that leave the view are aborted (the layer already passes an `AbortSignal`). Decoding stays in the GeoTIFF worker pool. Raise `GEOTIFF_POOL_SIZE` if tile decoding queues.
- **Time, elevation, ensemble, style.** These become part of the cache key. A time change refetches the visible tiles; particles keep their positions (`doResetParticles` = false).
- **Colour map.** `fetchWMSColormap` is unchanged.

To check with FEWS:

- **Components.** For rotated and curvilinear grids, does `convertVectortoRG` return U and V along true east and north (or the map axes of the requested CRS), or along the model grid? Check with a rotated-pole model and a known field.
- **Coarse levels.** Does FEWS average vectors when it downsamples, or pick the nearest cell? Picking aliases at coarse levels, which shows as flickering when zooming.
- **Masks.** Does the alpha or NoData mask follow the model's wet area at every level, so that spawning respects it (6)?
- **Cost.** Can FEWS serve a dozen tile requests per view quickly, and does it cache repeated tiles?

## API

| Addition | Purpose |
|---|---|
| `GeographicStreamlineVisualiser` | Geographic mode; takes the same options as `StreamlineVisualiser` |
| `StreamlineStyle.ParticlesOnly` | Trails in `particleColor` without a background (9) |
| `VelocityFieldSource` | Interface: given the view, returns the chunks to make resident and loads them. A whole regular field is the simplest implementation |
| `RegularVelocityChunk` | One chunk: values (`VelocityImage` or a float array, or an existing `WebGLTexture`, issue #80), coordinate system (lon/lat or EPSG:3857), origin and cell size, decoding |
| `RegularVelocityChunk.fromComponents(grid, u, v)` | Float32 components (m/s, NaN = missing), uploaded as `RG32F` with `-3e38` as the missing value |
| `VelocityImage.fromComponents(u, v, width, height)` | Quantises float components to RGBA8; also closes issue 5 of `FINDINGS-5.1.0.md` |
| `CurvilinearVelocityField` | Native `u`/`v` float arrays (NaN = missing) in row-major order on a `CurvilinearGrid` (2.3) |
| `CurvilinearGrid` | The cell centres, shared by fields that differ only in values, so that its textures are built once |
| `NestedVelocityField` | Up to two fields in priority order, sampled with fallback (2.5) |
| `WMSTileSource` | `VelocityFieldSource` for FEWS WMS: EPSG:3857 tiles with a halo (12) |
| `GeographicStreamlineVisualiser.setVelocityField(field, doResetParticles)` | Sets a regular, curvilinear or nested field; values are uploaded once |
| `GeographicStreamlineVisualiser.setView(view)` | Per-frame input: MapLibre's `shaderData` and `defaultProjectionData`, `metresPerPixel`, spawn table, world copies, and whether the camera changed. The counterpart of `setScaling` |
| `GeographicStreamlineLayer` | MapLibre custom layer: builds the view input each frame, owns the spawn table, takes a velocity field (a `VelocityFieldSource` from step 4), and forwards options, colour map and particle count |

All of it is additive: minor releases from 5.2.0. Export everything from `src/index.ts`, except map layers, which belong in `src/maplibre.ts`, as types only where possible (see `FINDINGS-5.1.0.md`, issue 3).

## Steps

Each step is one pull request with tests and a working example.

1. **Regular field and sampling.** `RegularVelocityChunk` (`fromImage`, `fromComponents`), `VelocityImage.fromComponents`, both value formats (`RG8` and `RG32F` with the `-3e38` sentinel), and the missing-aware bilinear sampling as a GLSL include. `VelocityFieldSource` moves to step 4, where its first user is. Unit tests for quantisation, coordinate maps (lon/lat with Tempo's cell-centre convention, and Mercator), wrapping and missing values.
2. **Geographic mode, phase 1.** All of the following together, released as 5.2.0:
   - shader assembly with MapLibre's prelude, the variant cache and the projection uniforms;
   - propagation on the sphere and the speed scale;
   - the spawn table and the respawn rules;
   - particles and sprites with `projectTile`, and trails cleared on camera change;
   - the composite on a domain mesh, and the style without a background;
   - `GeographicStreamlineLayer`;
   - a new `examples/maplibre_globe.html` with a projection toggle and a synthetic global field (zonal jets plus a few vortices).

   MapLibre 6 loads its worker from a URL that bundlers cannot see, so the example emits `maplibre-gl/dist/maplibre-gl-worker.mjs` with a `?url` import and passes it to `setWorkerUrl`. Without that the map does not load in a Vite build. The existing MapLibre examples may need the same.
   After this step, Tempo's IFS wind and DCSM waves can switch to geographic mode with a single regular field each, and stop building viewport images in WASM.
3. **Curvilinear and nested fields.** `CurvilinearVelocityField` with the lookup texture, the Newton step and the neighbour walk; `NestedVelocityField`. Example with a synthetic curvilinear grid nested in a regular one. Then Tempo's Kuststrook-in-DCSM view drops its last WASM velocity image.
4. **Chunks and FEWS tiles.** `VelocityFieldSource`, the texture array, chunk table and indirection texture, level selection, halo, residency, and `WMSTileSource`. Extend the FEWS example with a geographic mode, and answer the FEWS questions in 12.
5. **High-zoom precision** (11).
6. **Trail warp** (phase 2 of 8).
7. **Unstructured meshes in the browser** (2.3). Only if a source delivers them; FEWS does not need it.

## Acceptance

| Check | How | Pass |
|---|---|---|
| Advection is correct on the sphere | Vitest browser test: solid-body rotation `u = U cos φ`, `v = 0`. Run N transform feedback steps, read back | Latitude unchanged within 1e-5 rad; longitude advanced by `U t / R` (with the speed scale applied) within 0.1 % |
| Antimeridian and high latitudes | Same test with the rotation axis at 180° E, 30° N, so particles cross the antimeridian and reach 80° N (particles never reach the poles, see 3) | No resets caused by crossing; positions within 1e-4 of the analytic circle after 2.8 rad, and turned by the right angle within 0.1 % |
| No particles off the globe | Globe at zoom 1.5, read back after 200 frames | Every live particle projects inside clip space and in front of the horizon |
| Screen speed independent of zoom | Uniform 10 m/s field, Mercator at zoom 3 and 6, mean screen displacement per frame | Within 10 % |
| Sampling across chunks | A smooth analytic field split into tiles with different offsets and scales; sample along lines that cross tile edges | Matches the analytic field within one quantisation step; no seams |
| Curvilinear sampling | Kuststrook's cell centres with an analytic field; compare GPU samples with `tempo_grid::CurvilinearGrid` at random points, including in the smallest cells | Same cell found at ≥ 99.9 % of points; values within 1e-4 relative where the cell matches |
| Nested fields | Kuststrook nested in DCSM; sample along a line from open sea to the coast | Kuststrook's value wherever it has one, DCSM's elsewhere; no gaps at the boundary |
| Component rotation | Rotated-pole and projected (RD New) grids with a known eastward field, through each source | Sampled direction within 0.5° of east |
| FEWS tiles | Geographic mode against a FEWS test service, panning and zooming across levels | No seams or jumps between tiles and levels; repeated views are served from cache |
| Projection transition | Example at zoom 11.5, slowly zooming from 10 to 13 | Particles, trails and background stay aligned; no jumps between variants |
| Camera motion | Drag, rotate and pitch the globe | Particles stay on their map positions; phase 1: no smeared trails; phase 2: trails move with the map |
| Labels on top | Example with a vector style, layer added before the first symbol layer | Labels draw over particles and background |
| Screen mode unchanged | Existing tests and examples | All pass; the `maplibre` example looks the same |
| Cost | 20 000 particles, global 0.25° field, Apple M2, `EXT_disjoint_timer_query_webgl2` | GPU time < 2 ms per frame; spawn table rebuild < 1 ms |

**Status after step 2** (Apple M2 Pro, Chrome with ANGLE on Metal, the example's 0.5° global field, 20 000 particles, globe rotating):

- Automated: advection, antimeridian and high latitudes, screen speed (within 1 % of screen mode), respawning off screen, spawning evenly up to the screen edges, spawning only where there is data, world copies. Screen mode's tests all pass.
- Measured: GPU time 1.35 ms per frame (median), 1.6 ms at the 90th percentile. A spawn table rebuild takes about 2 ms, above the 1 ms target; rebuilt every other frame while the camera moves, that is about 1 ms per frame on average.
- Seen in the example: globe, Mercator with world copies, polar caps, labels on top, `ParticlesOnly`. Also checked by hand, no problems found: the projection transition while zooming, and drag, rotate and pitch.

**Status after step 3**, against Tempo's own `CurvilinearGrid::locate` on the real Kuststrook grid (991 × 310, 133 027 cells with coordinates, lookup texture 2048²), at 1 000 000 random points: half uniform over the bounding box, half per quad so that the smallest cells are hit often. The comparison ran once from a scratch crate; the grid is not in this repository, so the committed tests use synthetic grids with the same traits.

- CPU: the same quad at all 676 627 points inside, and none found outside; fractions within 3e-14.
- GPU, position within 0.1 cell of Tempo's: 99.999 % (uniform) and 99.993 % (small cells), against the 99.9 % target. Lost points: 1 of 176 627, and 32 of 500 000. Found outside the grid: 5 of 323 373.
- GPU, the strictly same quad: 99.5 %. The rest lie within about 0.01 cell of a shared edge, where float32 positions cannot tell the quads apart and either gives the same value.
- GPU, values of an analytic field: 99.9999 % within 1e-4 relative, worst 1.8e-3.
- Measured: In the headless test browser, `CurvilinearGrid` builds in about 35 ms and its lookup texture in about 39 ms. The nested example runs at 60 fps with 10 000 particles on an Apple M2 Pro, in both projections. GPU time per frame has not been measured against the target, and Tempo itself has not been switched over.

## Out of scope

- Terrain and 3D elevation of particles.
- Interpolation between time steps (`FINDINGS-5.1.0.md`, issue 7, and issue #79). Geographic mode makes it easier, because both lead times share the coordinate map, and Tempo already holds every lead time of a run in memory. It can follow as a second value texture and a blend factor.
- Projections other than Mercator and globe that are registered with `addProjection`.

## Open questions

- **Should geographic mode replace screen mode in the long run?** It never refetches a whole image on pan, never resets particles on `moveend`, and works in every projection. With chunked sources (2.4) and FEWS tiles (12) it no longer needs the whole domain at native resolution, which was its main cost. If step 4 works, screen mode has little left that geographic mode lacks.
- **FEWS: components, coarse levels, masks and cost.** See the checklist at the end of 12. These decide whether `WMSTileSource` can replace the current `WMSStreamlineLayer` fetching.
- **Exact interpolation in curvilinear cells.** Tempo's field shader interpolates over a triangle split; its API and hover lookups invert the bilinear map. The particles follow the inversion (2.3). If Tempo changes its field shader to match, drawing, hover values and particles all agree.
- **Particle density on a zoomed-out globe.** The globe covers only part of the screen there, so with a fixed count the visible density rises. Scaling the active count by the spawn table's valid fraction (which now includes loaded data and the wet mask) would keep the density constant. Decide after seeing the example.
- **Tempo's coordinate system.** Kuststrook's cell centres are WGS84 lon/lat by convention; no EPSG code is stored. That's fine for now, but a source with projected coordinates would need one.
