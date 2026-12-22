import { expect, test, vi } from 'vite-plus/test'
import type { CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl'
import {
  GeographicArrowLayer,
  computeVisibleMercatorBounds
} from '@/geographic/arrow-layer'
import {
  GeographicArrowVisualiser,
  computeArrowDrawPasses,
  computeDyadicLevel,
  type GeographicArrowOptions,
  type GeographicArrowView
} from '@/geographic/arrow-visualiser'
import type {
  ProjectionShaderData,
  ProjectionUniformData
} from '@/geographic/programs'
import {
  MISSING_FLOAT_SENTINEL,
  RegularVelocityChunk,
  type RegularGrid,
  type VelocityTextureField
} from '@/geographic/regular-velocity-chunk'
import { Colormap } from '@/utils/colormap'
import { globalField as globalFieldOf } from './utils/geographic'

const WIDTH = 256
const HEIGHT = 256

const mercatorShaderData: ProjectionShaderData = {
  variantName: 'mercator',
  vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
  define: '#define PROJECTION_MERCATOR'
}

// Synthetic globe prelude that clips points with mercator.x > 0.75 behind the
// far plane (z = 2 * w) to exercise GLOBE horizon culling and limb fallback.
const syntheticGlobeShaderData: ProjectionShaderData = {
  variantName: 'globe',
  vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
uniform float u_projection_transition;
vec4 projectTile(vec2 p) {
  vec4 result = u_projection_matrix * vec4(p, 0.0, 1.0);
  if (p.x > 0.75) { result.z = 2.0 * result.w; }
  return result;
}`,
  define: '#define GLOBE'
}

function mercatorMatrix(
  west: number,
  east: number,
  north: number,
  south: number
): number[] {
  const sx = 2 / (east - west)
  const tx = -(east + west) / (east - west)
  const sy = -2 / (south - north)
  const ty = (south + north) / (south - north)
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1]
}

function makeProjection(
  matrix: number[],
  projectionTransition = 0
): ProjectionUniformData {
  return {
    mainMatrix: matrix,
    fallbackMatrix: matrix,
    tileMercatorCoords: [0, 0, 1, 1],
    clippingPlane: [0, 0, 0, 0],
    projectionTransition
  }
}

const worldMatrix = mercatorMatrix(0, 1, 0, 1)

function createContext(width = WIDTH, height = HEIGHT): WebGL2RenderingContext {
  const canvas = new OffscreenCanvas(width, height)
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false })
  if (!gl) throw new Error('Failed to create WebGL2 context.')
  return gl
}

function createColormap(end = 20): Colormap {
  return new Colormap(
    [0, end],
    [
      { r: 0, g: 0, b: 255 },
      { r: 255, g: 0, b: 0 }
    ]
  )
}

function globalField(
  f: (lon: number, lat: number) => [number, number],
  spacing = 5
): RegularVelocityChunk {
  return globalFieldOf(f, spacing)
}

function readPixels(
  gl: WebGL2RenderingContext,
  width = WIDTH,
  height = HEIGHT
): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  return pixels
}

function pixelAt(
  pixels: Uint8Array,
  x: number,
  y: number,
  width = WIDTH
): [number, number, number, number] {
  const i = (y * width + x) * 4
  return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!]
}

function regionStats(
  pixels: Uint8Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width = WIDTH
): {
  nonZeroCount: number
  maxAlpha: number
  sumAlpha: number
  centroidX: number
  centroidY: number
  minX: number
  maxX: number
  minY: number
  maxY: number
} {
  let nonZeroCount = 0
  let maxAlpha = 0
  let sumAlpha = 0
  let wx = 0
  let wy = 0
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const a = pixels[(y * width + x) * 4 + 3]!
      if (a > 0) {
        nonZeroCount++
        if (a > maxAlpha) maxAlpha = a
        sumAlpha += a
        wx += x * a
        wy += y * a
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  return {
    nonZeroCount,
    maxAlpha,
    sumAlpha,
    centroidX: sumAlpha > 0 ? wx / sumAlpha : Number.NaN,
    centroidY: sumAlpha > 0 ? wy / sumAlpha : Number.NaN,
    minX,
    maxX,
    minY,
    maxY
  }
}

async function createVisualiser(
  gl: WebGL2RenderingContext,
  options: GeographicArrowOptions = {},
  colormap: Colormap | undefined = createColormap(),
  shaderData: ProjectionShaderData = mercatorShaderData
): Promise<GeographicArrowVisualiser> {
  const visualiser = new GeographicArrowVisualiser(gl, WIDTH, HEIGHT, options)
  visualiser.initialise(colormap)
  await visualiser.prepareProjection(shaderData)
  return visualiser
}

function renderOnce(
  gl: WebGL2RenderingContext,
  visualiser: GeographicArrowVisualiser,
  view: GeographicArrowView
): Uint8Array {
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  visualiser.setView(view)
  visualiser.renderFrame()
  return readPixels(gl)
}

test('computeDyadicLevel computes nested dyadic levels and clamps extremes', () => {
  // At zoom 0 with 32px spacing: 512 / 32 = 16 = 2^4 → levelBase = 4, levelFine = 5.
  expect(computeDyadicLevel(0, 32)).toEqual({
    zCont: 4,
    levelBase: 4,
    levelFine: 5,
    cellSize: 1 / 32
  })

  // Non-power-of-two spacing still produces a continuous zCont.
  const mid = computeDyadicLevel(2.5, 40)
  expect(mid.zCont).toBeCloseTo(2.5 + Math.log2(512 / 40), 10)
  expect(mid.levelFine).toBe(Math.floor(mid.zCont) + 1)
  expect(mid.levelBase).toBe(mid.levelFine - 1)

  // Extreme zooms clamp safely to [1, 24] so int/float32 remain exact in GLSL.
  expect(computeDyadicLevel(-10, 32).levelFine).toBe(1)
  expect(computeDyadicLevel(25, 32).levelFine).toBe(24)
})

test('computeArrowDrawPasses handles world copies, wrapping, and globe antimeridian split', () => {
  // Wrapping global field across two Mercator world copies has zero duplicate at ix = N.
  const mercatorPasses = computeArrowDrawPasses(
    { west: 0, east: 1, north: 0, south: 1 },
    true,
    { west: -0.25, east: 0.5, north: 0.25, south: 0.75 },
    [-1, 0],
    4, // N = 16
    false
  )
  expect(mercatorPasses).toEqual([
    { ixMin: 12, ixMax: 15, iyMin: 4, iyMax: 12, worldOffset: -1 },
    { ixMin: 0, ixMax: 8, iyMin: 4, iyMax: 12, worldOffset: 0 }
  ])

  // Globe view crossing the antimeridian splits into two [0, 1) passes with worldOffset 0.
  const globePasses = computeArrowDrawPasses(
    { west: 0, east: 1, north: 0, south: 1 },
    true,
    { west: 0.875, east: 1.125, north: 0.25, south: 0.75 },
    [0, 0],
    4,
    true
  )
  expect(globePasses).toEqual([
    { ixMin: 14, ixMax: 15, iyMin: 4, iyMax: 12, worldOffset: 0 },
    { ixMin: 0, ixMax: 2, iyMin: 4, iyMax: 12, worldOffset: 0 }
  ])

  // Disjoint regional field returns no passes.
  expect(
    computeArrowDrawPasses(
      { west: 0.4, east: 0.5, north: 0.2, south: 0.3 },
      false,
      { west: 0.6, east: 0.8, north: 0.2, south: 0.3 },
      [0, 0],
      5,
      false
    )
  ).toEqual([])
})

test('computeVisibleMercatorBounds detects antimeridian wrap on globe and low-zoom full-globe fallback', () => {
  // Globe view centred on the antimeridian (lng 170° .. -170°) at zoom 5.
  const antimeridianMap = {
    unproject([x, y]: [number, number]) {
      const lngRaw = 170 + (x / 100) * 20 // 170 .. 190
      const lng = lngRaw > 180 ? lngRaw - 360 : lngRaw
      const lat = 10 - (y / 100) * 20
      return { lng, lat }
    },
    project({ lng, lat }: { lng: number; lat: number }) {
      const lngUnwrapped = lng < 0 ? lng + 360 : lng
      return {
        x: ((lngUnwrapped - 170) / 20) * 100,
        y: ((10 - lat) / 20) * 100
      }
    }
  } as unknown as MapLibreMap

  const bounds = computeVisibleMercatorBounds(
    antimeridianMap,
    100,
    100,
    true,
    5,
    36
  )
  expect(bounds).not.toBeNull()
  // Visible arc wraps across mx = 1.0 (170°E ≈ 0.972 to 190°E ≈ 1.028).
  expect(bounds!.west).toBeLessThan(170 / 360 + 0.5)
  expect(bounds!.east).toBeGreaterThan(190 / 360 + 0.5)

  // Globe view at low zoom with sky around the edges falls back to null (full domain).
  const fullGlobeMap = {
    unproject([x, y]: [number, number]) {
      if (x === 0 || y === 0) return { lng: Number.NaN, lat: Number.NaN }
      return { lng: (x / 100 - 0.5) * 120, lat: (0.5 - y / 100) * 120 }
    },
    project({ lng, lat }: { lng: number; lat: number }) {
      return { x: (lng / 120 + 0.5) * 100, y: (0.5 - lat / 120) * 100 }
    }
  } as unknown as MapLibreMap

  expect(
    computeVisibleMercatorBounds(fullGlobeMap, 100, 100, true, 1.5, 36)
  ).toBeNull()
})

test('GeographicArrowVisualiser renders arrows and skips missing cells', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 64,
    minLengthPx: 20,
    maxLengthPx: 20,
    strokeWidthPx: 3,
    color: '#ffffff'
  })

  // Wet in eastern hemisphere (lon > 0), missing in western hemisphere (lon <= 0).
  const field = globalField(lon =>
    lon > 0 ? [10, 0] : [Number.NaN, Number.NaN]
  )
  visualiser.setVelocityField(field)

  const pixels = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })

  // Western half (x in 16..100) should be completely empty.
  expect(regionStats(pixels, 16, 32, 100, 224).nonZeroCount).toBe(0)
  // Eastern half (x in 156..240) should contain rendered white arrows.
  expect(regionStats(pixels, 156, 32, 240, 224).nonZeroCount).toBeGreaterThan(
    50
  )

  visualiser.destruct()
})

test('arrow positions are strictly pan-invariant under sub-cell camera shifts', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 64,
    minLengthPx: 20,
    maxLengthPx: 20,
    strokeWidthPx: 3,
    color: '#ffffff'
  })
  visualiser.setVelocityField(globalField(() => [10, 0]))

  // At zoom 0, spacingPx 64 → levelBase = 3 (deltaBase = 1/8 = 0.125),
  // so (mx = 0.5, my = 0.5) is a coarse lattice node.
  const viewWidth = 0.5
  const viewHeight = 0.5
  // Unpanned view: mx in [0.25, 0.75], my in [0.25, 0.75] → (0.5, 0.5) sits at (128, 128).
  const pixelsA = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(mercatorMatrix(0.25, 0.75, 0.25, 0.75)),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: (40_075_000 * viewWidth) / WIDTH,
    worldCopies: [0, 0]
  })
  const statsA = regionStats(pixelsA, 108, 108, 148, 148)
  expect(statsA.nonZeroCount).toBeGreaterThan(20)

  // Pan the camera east by 13px and north by 7px (non-multiple of lattice spacing).
  // Moving the camera east shifts the rendered arrow LEFT by 13px; moving north shifts it DOWN by 7px in GL y.
  const panPxX = 13
  const panPxY = 7
  const dmx = (panPxX / WIDTH) * viewWidth
  const dmy = (panPxY / HEIGHT) * viewHeight

  const pixelsB = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(
      mercatorMatrix(0.25 + dmx, 0.75 + dmx, 0.25 - dmy, 0.75 - dmy)
    ),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: (40_075_000 * viewWidth) / WIDTH,
    worldCopies: [0, 0]
  })
  const statsB = regionStats(
    pixelsB,
    108 - panPxX,
    108 - panPxY,
    148 - panPxX,
    148 - panPxY
  )
  expect(statsB.nonZeroCount).toBeGreaterThan(20)
  // Centroid shifts by the exact camera pan — zero lattice drift.
  expect(statsA.centroidX - statsB.centroidX).toBeCloseTo(panPxX, 0)
  expect(statsA.centroidY - statsB.centroidY).toBeCloseTo(panPxY, 0)

  visualiser.destruct()
})

test('zooming smoothly fades in odd-index midpoint arrows without moving coarse arrows', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 64,
    minLengthPx: 18,
    maxLengthPx: 18,
    strokeWidthPx: 3,
    color: '#ffffff'
  })
  visualiser.setVelocityField(globalField(() => [10, 0]))

  // At spacingPx = 64, zoom = 0 → levelBase = 3 (spacing 1/8 = 0.125),
  // levelFine = 4 (spacing 1/16 = 0.0625).
  // Coarse point: (mx = 0.5, my = 0.5) → pixel (128, 128).
  // Odd midpoint: (mx = 0.5625, my = 0.5) → pixel (144, 128).
  const baseView = (zoom: number): GeographicArrowView => ({
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })

  const p0 = renderOnce(gl, visualiser, baseView(0.0))
  const pHalf = renderOnce(gl, visualiser, baseView(0.5))
  const pFull = renderOnce(gl, visualiser, baseView(0.99))

  // Coarse arrow at (128, 128) stays full opacity and stationary across all zooms.
  expect(regionStats(p0, 123, 123, 133, 133).maxAlpha).toBeGreaterThan(240)
  expect(regionStats(pHalf, 123, 123, 133, 133).maxAlpha).toBeGreaterThan(240)
  expect(regionStats(pFull, 123, 123, 133, 133).maxAlpha).toBeGreaterThan(240)

  // Odd midpoint at (144, 128) is absent at z=0, half alpha at z=0.5, full at z=0.99.
  const mid0 = regionStats(p0, 141, 125, 147, 131).maxAlpha
  const midHalf = regionStats(pHalf, 141, 125, 147, 131).maxAlpha
  const midFull = regionStats(pFull, 141, 125, 147, 131).maxAlpha
  expect(mid0).toBe(0)
  expect(midHalf).toBeGreaterThan(100)
  expect(midHalf).toBeLessThan(165)
  expect(midFull).toBeGreaterThan(235)

  visualiser.destruct()
})

test('flat Mercator has no 60N seam while globe applies isotropic polar thinning and horizon culling', async () => {
  const gl = createContext()
  const field = globalField(() => [10, 0])

  // Use spacingPx = 64, zoom = 0 → levelBase = 3, levelFine = 4 (N = 16).
  // Node (ix = 6, iy = 4) → mx = 0.375 (pixel x = 96), my = 0.25 (lat ≈ 66.5N, pixel y = 192).
  // Its dyadic order is r = ctz(6 | 4) = ctz(6) = 1.
  // Node (ix = 4, iy = 4) → mx = 0.25 (pixel x = 64), my = 0.25 (lat ≈ 66.5N, pixel y = 192).
  // Its dyadic order is r = ctz(4 | 4) = 2.
  // Node (ix = 14, iy = 8) → mx = 0.875 (> 0.75, clipped behind horizon in syntheticGlobeShaderData).
  const mercVis = await createVisualiser(
    gl,
    {
      spacingPx: 64,
      minLengthPx: 14,
      maxLengthPx: 14,
      strokeWidthPx: 3,
      color: '#ffffff'
    },
    undefined,
    mercatorShaderData
  )
  mercVis.setVelocityField(field)

  const mercPixels = renderOnce(gl, mercVis, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix, 0),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })
  // On flat Mercator, BOTH r=1 (x=96, y=192) and r=2 (x=64, y=192) at 66.5N draw at full alpha.
  expect(regionStats(mercPixels, 92, 188, 100, 196).maxAlpha).toBeGreaterThan(
    240
  )
  expect(regionStats(mercPixels, 60, 188, 68, 196).maxAlpha).toBeGreaterThan(
    240
  )
  mercVis.destruct()

  // On Globe (projectionTransition = 1), cos(66.5N) ≈ 0.398 → log2(cos(lat)) ≈ -1.33,
  // so r=1 fades out completely while r=2 remains visible, and mx > 0.75 is horizon-culled.
  const globeVis = await createVisualiser(
    gl,
    {
      spacingPx: 64,
      minLengthPx: 14,
      maxLengthPx: 14,
      strokeWidthPx: 3,
      color: '#ffffff'
    },
    undefined,
    syntheticGlobeShaderData
  )
  globeVis.setVelocityField(field)

  const globePixels = renderOnce(gl, globeVis, {
    shaderData: syntheticGlobeShaderData,
    projectionData: makeProjection(worldMatrix, 1),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })

  // r=1 at 66.5N is thinned out on globe.
  expect(regionStats(globePixels, 92, 188, 100, 196).maxAlpha).toBe(0)
  // r=2 at 66.5N stays visible on globe.
  expect(regionStats(globePixels, 60, 188, 68, 196).maxAlpha).toBeGreaterThan(
    150
  )
  // Behind-horizon node at (mx = 0.875, my = 0.5) → pixel (224, 128) is culled.
  expect(regionStats(globePixels, 214, 118, 234, 138).nonZeroCount).toBe(0)
  // Limb node right at (mx = 0.75, my = 0.5) → pixel (192, 128): eastward `ahead` crosses
  // mx > 0.75 (behind horizon), so backward fallback still orients and draws the arrow!
  expect(
    regionStats(globePixels, 184, 120, 200, 136).nonZeroCount
  ).toBeGreaterThan(10)

  globeVis.destruct()
})

test('arrows orient along flow direction (east vs north)', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 128,
    minLengthPx: 40,
    maxLengthPx: 40,
    strokeWidthPx: 3,
    color: '#ffffff'
  })

  const view: GeographicArrowView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  }

  // Pure eastward arrow centred at (128, 128): wider horizontally than vertically.
  visualiser.setVelocityField(globalField(() => [10, 0]))
  const eastPixels = renderOnce(gl, visualiser, view)
  const eastStats = regionStats(eastPixels, 100, 100, 156, 156)
  expect(eastStats.maxX - eastStats.minX).toBeGreaterThan(
    (eastStats.maxY - eastStats.minY) * 1.5
  )
  // Arrowhead sits on the east (+X) half, so alpha mass is larger on x > 128 than x < 128.
  const eastRightMass = regionStats(eastPixels, 129, 100, 156, 156).sumAlpha
  const eastLeftMass = regionStats(eastPixels, 100, 100, 127, 156).sumAlpha
  expect(eastRightMass).toBeGreaterThan(eastLeftMass)

  // Pure northward arrow centred at (128, 128): taller vertically than horizontally.
  visualiser.setVelocityField(globalField(() => [0, 10]))
  const northPixels = renderOnce(gl, visualiser, view)
  const northStats = regionStats(northPixels, 100, 100, 156, 156)
  expect(northStats.maxY - northStats.minY).toBeGreaterThan(
    (northStats.maxX - northStats.minX) * 1.5
  )
  // Arrowhead sits on the north (+Y in GL readPixels) half.
  const northTopMass = regionStats(northPixels, 100, 129, 156, 156).sumAlpha
  const northBottomMass = regionStats(northPixels, 100, 100, 156, 127).sumAlpha
  expect(northTopMass).toBeGreaterThan(northBottomMass)

  visualiser.destruct()
})

test('supports speed-scaled length, calmStyle hide/dot, colormap vs uniform color, and SDF halo', async () => {
  const gl = createContext()
  const colormap = createColormap(20)
  const visualiser = await createVisualiser(
    gl,
    {
      spacingPx: 128,
      minLengthPx: 12,
      maxLengthPx: 44,
      strokeWidthPx: 3,
      minSpeed: 1,
      maxSpeed: 20
    },
    colormap
  )
  const view: GeographicArrowView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  }

  // Slow eastward field (2 m/s) → short, mostly blue arrow.
  visualiser.setVelocityField(globalField(() => [2, 0]))
  const slowPixels = renderOnce(gl, visualiser, view)
  const slowStats = regionStats(slowPixels, 96, 96, 160, 160)
  const slowCenter = pixelAt(slowPixels, 128, 128)
  expect(slowCenter[2]).toBeGreaterThan(slowCenter[0])

  // Fast eastward field (20 m/s) → much longer, red arrow.
  visualiser.setVelocityField(globalField(() => [20, 0]))
  const fastPixels = renderOnce(gl, visualiser, view)
  const fastStats = regionStats(fastPixels, 96, 96, 160, 160)
  const fastCenter = pixelAt(fastPixels, 128, 128)
  expect(fastCenter[0]).toBeGreaterThan(220)
  expect(fastCenter[2]).toBeLessThan(30)
  expect(fastStats.maxX - fastStats.minX).toBeGreaterThan(
    (slowStats.maxX - slowStats.minX) * 2
  )

  // Calm speed (0.2 < minSpeed = 1): hidden by default, dot when calmStyle === 'dot'.
  visualiser.setVelocityField(globalField(() => [0.2, 0]))
  expect(
    regionStats(renderOnce(gl, visualiser, view), 116, 116, 140, 140)
      .nonZeroCount
  ).toBe(0)
  visualiser.setOptions({ calmStyle: 'dot' })
  const dotStats = regionStats(
    renderOnce(gl, visualiser, view),
    116,
    116,
    140,
    140
  )
  expect(dotStats.nonZeroCount).toBeGreaterThan(4)
  expect(dotStats.maxX - dotStats.minX).toBeLessThan(12)

  // Uniform colour override + contrasting halo.
  visualiser.setVelocityField(globalField(() => [20, 0]))
  visualiser.setOptions({
    calmStyle: 'hide',
    color: '#00ff00',
    haloColor: '#000000',
    haloWidthPx: 0
  })
  const noHaloPixels = renderOnce(gl, visualiser, view)
  const greenCenter = pixelAt(noHaloPixels, 128, 128)
  expect(greenCenter[1]).toBeGreaterThan(240)
  expect(greenCenter[0]).toBeLessThan(10)
  const noHaloCount = regionStats(noHaloPixels, 96, 96, 160, 160).nonZeroCount

  visualiser.setOptions({ haloWidthPx: 3 })
  const haloPixels = renderOnce(gl, visualiser, view)
  const haloCount = regionStats(haloPixels, 96, 96, 160, 160).nonZeroCount
  expect(haloCount).toBeGreaterThan(noHaloCount)

  // Clearing `color: undefined` restores colormap colouring (red at 20 m/s).
  visualiser.setOptions({ color: undefined, haloWidthPx: 0 })
  const restoredCenter = pixelAt(renderOnce(gl, visualiser, view), 128, 128)
  expect(restoredCenter[0]).toBeGreaterThan(220)
  expect(restoredCenter[1]).toBeLessThan(20)

  visualiser.destruct()
})

test('accepts caller-owned VelocityTextureField without taking ownership', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 128,
    minLengthPx: 24,
    maxLengthPx: 24,
    strokeWidthPx: 3,
    color: '#ffffff'
  })

  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 4,
    ny: 2,
    x0: -135,
    y0: 45,
    dx: 90,
    dy: -90
  }
  const externalTex = gl.createTexture()!
  gl.bindTexture(gl.TEXTURE_2D, externalTex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, 4, 2)

  // Fill with valid eastward velocity.
  const data = new Float32Array(4 * 2 * 2)
  for (let i = 0; i < 8; i++) {
    data[2 * i] = 10
    data[2 * i + 1] = 0
  }
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 2, gl.RG, gl.FLOAT, data)
  gl.bindTexture(gl.TEXTURE_2D, null)

  const textureField: VelocityTextureField = {
    grid,
    texture: externalTex,
    encoding: { type: 'float' }
  }
  visualiser.setVelocityField(textureField)

  const view: GeographicArrowView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  }
  expect(
    regionStats(renderOnce(gl, visualiser, view), 100, 100, 156, 156)
      .nonZeroCount
  ).toBeGreaterThan(20)

  // Mutate the external texture in place to all missing and re-render.
  data.fill(MISSING_FLOAT_SENTINEL)
  gl.bindTexture(gl.TEXTURE_2D, externalTex)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 2, gl.RG, gl.FLOAT, data)
  gl.bindTexture(gl.TEXTURE_2D, null)
  visualiser.setVelocityField({ ...textureField })
  expect(
    regionStats(renderOnce(gl, visualiser, view), 100, 100, 156, 156)
      .nonZeroCount
  ).toBe(0)

  // Replacing with a CPU chunk and destructing must NOT delete the caller's texture.
  visualiser.setVelocityField(globalField(() => [5, 0]))
  expect(gl.isTexture(externalTex)).toBe(true)
  visualiser.destruct()
  expect(gl.isTexture(externalTex)).toBe(true)
  gl.deleteTexture(externalTex)
})

test('validates invalid arrow options', () => {
  const gl = createContext()
  expect(
    () => new GeographicArrowVisualiser(gl, WIDTH, HEIGHT, { spacingPx: 0 })
  ).toThrow()
  expect(
    () =>
      new GeographicArrowVisualiser(gl, WIDTH, HEIGHT, { strokeWidthPx: -1 })
  ).toThrow()
  expect(
    () => new GeographicArrowVisualiser(gl, WIDTH, HEIGHT, { speedExponent: 0 })
  ).toThrow()
  expect(
    () => new GeographicArrowVisualiser(gl, WIDTH, HEIGHT, { haloWidthPx: -2 })
  ).toThrow()
})

test('GeographicArrowLayer keeps its options if new ones are invalid', () => {
  const gl = createContext()
  const map = {
    triggerRepaint: vi.fn(),
    on: vi.fn(),
    off: vi.fn()
  } as unknown as MapLibreMap
  const layer = new GeographicArrowLayer('invalid-options', {
    colormap: createColormap(20),
    arrowOptions: { spacingPx: 128 }
  })
  const setInvalidOptions = () => layer.setOptions({ spacingPx: 0 })

  // Before the layer is added, while it is on the map and after removing it.
  expect(setInvalidOptions).toThrow(RangeError)
  layer.onAdd(map, gl)
  expect(setInvalidOptions).toThrow(RangeError)
  expect(layer.visualiser!.options.spacingPx).toBe(128)
  layer.onRemove()
  expect(setInvalidOptions).toThrow(RangeError)
  layer.setOptions({ opacity: 0.5 })
  layer.onAdd(map, gl)
  expect(layer.visualiser!.options).toMatchObject({ spacingPx: 128, opacity: 0.5 })
  layer.onRemove()
})

test('GeographicArrowLayer has no idle repaint loop and repaints on updates without redundant unprojects', async () => {
  const gl = createContext()
  const triggerRepaint = vi.fn()
  const unproject = vi.fn(([x, y]: [number, number]) => ({
    lng: (x / WIDTH - 0.5) * 360,
    lat: (0.5 - y / HEIGHT) * 140,
    distanceTo: () => 40_075_000 / WIDTH
  }))
  const project = vi.fn(({ lng, lat }: { lng: number; lat: number }) => ({
    x: (lng / 360 + 0.5) * WIDTH,
    y: (0.5 - lat / 140) * HEIGHT
  }))

  const mockMap = {
    triggerRepaint,
    on: vi.fn(),
    off: vi.fn(),
    getZoom: () => 0,
    getCanvas: () => ({ clientWidth: WIDTH, clientHeight: HEIGHT }),
    unproject,
    project
  } as unknown as MapLibreMap

  const layer = new GeographicArrowLayer('arrows', {
    colormap: createColormap(),
    arrowOptions: { spacingPx: 64 }
  })
  layer.onAdd(mockMap, gl)
  await layer.waitForInitialisation()
  await layer.visualiser!.prepareProjection(mercatorShaderData)

  const fieldA = globalField(() => [10, 0])
  layer.setVelocityField(fieldA)
  triggerRepaint.mockClear()
  unproject.mockClear()

  const renderArgs = {
    shaderData: mercatorShaderData,
    defaultProjectionData: makeProjection(worldMatrix)
  } as unknown as CustomRenderMethodInput

  // First render computes view state and does NOT schedule an idle repaint.
  layer.render(gl, renderArgs)
  expect(triggerRepaint).not.toHaveBeenCalled()
  const firstFrameUnprojects = unproject.mock.calls.length
  expect(firstFrameUnprojects).toBeGreaterThan(0)

  // Updating the field triggers a repaint, and re-rendering with the same camera
  // skips view-bounds unprojection completely.
  layer.setVelocityField(globalField(() => [5, 5]))
  expect(triggerRepaint).toHaveBeenCalledTimes(1)
  triggerRepaint.mockClear()
  unproject.mockClear()

  layer.render(gl, renderArgs)
  expect(triggerRepaint).not.toHaveBeenCalled()
  expect(unproject).not.toHaveBeenCalled()

  // setOptions and setColorMap both trigger repaints synchronously.
  layer.setOptions({ opacity: 0.6 })
  expect(triggerRepaint).toHaveBeenCalledTimes(1)
  layer.setColorMap(createColormap(10))
  expect(triggerRepaint).toHaveBeenCalledTimes(2)

  layer.onRemove()
  expect(layer.visualiser).toBeNull()
})

test('handles headScale=0, speed===minSpeed with fractional speedExponent, and early fade-in without NaN', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(gl, {
    spacingPx: 128,
    minLengthPx: 10,
    maxLengthPx: 28,
    strokeWidthPx: 2,
    headScale: 0,
    minSpeed: 2,
    maxSpeed: 20,
    speedExponent: 0.65,
    color: '#ffffff'
  })

  // Exact speed === minSpeed with fractional speedExponent and headScale === 0:
  // must draw a clean shaft stick without pow(0, 0.65) or triangle 0/0 NaN.
  visualiser.setVelocityField(globalField(() => [2, 0]))
  const stickPixels = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })
  const stickStats = regionStats(stickPixels, 118, 118, 138, 138)
  expect(stickStats.nonZeroCount).toBeGreaterThan(8)
  expect(stickStats.maxX - stickStats.minX).toBeGreaterThan(
    stickStats.maxY - stickStats.minY
  )

  // minLengthPx = 0 at speed === minSpeed emits a degenerate quad cleanly (0 pixels).
  visualiser.setOptions({ minLengthPx: 0, headScale: 0.35 })
  const zeroLenPixels = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })
  expect(regionStats(zeroLenPixels, 118, 118, 138, 138).nonZeroCount).toBe(0)

  // Early fade-in (fade ≈ 0.05) with minLengthPx = 10, strokeWidthPx = 2:
  // arrow_length ≈ 4.3px must still render cleanly without inverted clamp bounds.
  visualiser.setOptions({
    spacingPx: 64,
    minLengthPx: 10,
    maxLengthPx: 28,
    strokeWidthPx: 2,
    headScale: 0.35
  })
  const fadeInPixels = renderOnce(gl, visualiser, {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(worldMatrix),
    zoom: 0.05,
    pixelRatio: 1,
    metresPerPixel: 40_075_000 / WIDTH,
    worldCopies: [0, 0]
  })
  // Odd midpoint at (144, 128) renders faintly (~5% alpha) with bounded extent.
  const midStats = regionStats(fadeInPixels, 140, 124, 148, 132)
  expect(midStats.maxAlpha).toBeGreaterThan(0)
  expect(midStats.maxAlpha).toBeLessThan(40)

  visualiser.destruct()
})

test('GeographicArrowLayer replays setOptions and setColorMap called before initialise resolves', async () => {
  const gl = createContext()
  const triggerRepaint = vi.fn()
  const mockMap = {
    triggerRepaint,
    on: vi.fn(),
    off: vi.fn(),
    getZoom: () => 0,
    getCanvas: () => ({ clientWidth: WIDTH, clientHeight: HEIGHT }),
    unproject: ([x, y]: [number, number]) => ({
      lng: (x / WIDTH - 0.5) * 360,
      lat: (0.5 - y / HEIGHT) * 140,
      distanceTo: () => 40_075_000 / WIDTH
    }),
    project: ({ lng, lat }: { lng: number; lat: number }) => ({
      x: (lng / 360 + 0.5) * WIDTH,
      y: (0.5 - lat / 140) * HEIGHT
    })
  } as unknown as MapLibreMap

  const layer = new GeographicArrowLayer('early-updates', {
    colormap: createColormap(20),
    arrowOptions: { spacingPx: 128, minLengthPx: 24, maxLengthPx: 24 }
  })

  // Start onAdd without awaiting initialise(), then immediately call setOptions and setColorMap.
  layer.onAdd(mockMap, gl)
  layer.setOptions({ opacity: 0.5, haloWidthPx: 2 })
  const greenColormap = new Colormap(
    [0, 10],
    [
      { r: 0, g: 255, b: 0 },
      { r: 0, g: 255, b: 0 }
    ]
  )
  layer.setColorMap(greenColormap)
  layer.setVelocityField(globalField(() => [10, 0]))

  await layer.waitForInitialisation()
  await layer.visualiser!.prepareProjection(mercatorShaderData)

  expect(layer.visualiser!.options.opacity).toBe(0.5)
  expect(layer.visualiser!.options.haloWidthPx).toBe(2)

  // Verify the updated green colormap actually took effect on render.
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  layer.render(gl, {
    shaderData: mercatorShaderData,
    defaultProjectionData: makeProjection(worldMatrix)
  } as unknown as CustomRenderMethodInput)
  // Verify both the updated green colormap and opacity (0.5) took effect on render.
  const center = pixelAt(readPixels(gl), 128, 128)
  expect(center[1]).toBeGreaterThan(100)
  expect(center[0]).toBeLessThan(10)
  expect(center[2]).toBeLessThan(10)
  expect(center[3]).toBeGreaterThan(110)
  expect(center[3]).toBeLessThan(190)

  layer.onRemove()
})
