import {
  RegularVelocityChunk,
  type RegularGrid
} from '@/geographic/regular-velocity-chunk'
import type {
  ProjectionShaderData,
  ProjectionUniformData
} from '@/geographic/programs'
import type { SpawnTable } from '@/geographic/visualiser'
import { StreamlineStyle } from '@/render'
import { Colormap } from '@/utils/colormap'
import { VelocityImage } from '@/utils/velocity-image'
import type { StreamlineVisualiserOptions } from '@/visualiser'

/** Drawing-buffer size; defaults to a 4K (or 1920 × 1080 CSS px at DPR 2) screen. */
export const WIDTH = Number(import.meta.env['VITE_BENCH_WIDTH'] ?? 3840)
export const HEIGHT = Number(import.meta.env['VITE_BENCH_HEIGHT'] ?? 2160)
/** Frame time step: 60 fps. */
export const DT = 1 / 60

const WARMUP_CALLS = 40
const BATCHES = 12
const CALLS_PER_BATCH = 25

export interface Stats {
  median: number
  p95: number
  mean: number
  min: number
}

export interface Measurement {
  /** Milliseconds per call including GPU work, synchronised every call. */
  total: Stats
  /** Milliseconds per call spent on the CPU issuing the work. */
  cpu?: Stats
}

export function createContext(): WebGL2RenderingContext {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT)
  const gl = canvas.getContext('webgl2', {
    premultipliedAlpha: false,
    antialias: false
  })
  if (!gl) throw new Error('Failed to create WebGL2 context.')
  return gl
}

const pixel = new Uint8Array(4)

/** Wait for the GPU: a 1-pixel readback from the drawing buffer. */
export function sync(gl: WebGL2RenderingContext): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
}

export function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b)
  const quantile = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length
  const round = (x: number) => Math.round(x * 1e4) / 1e4
  return {
    median: round(quantile(0.5)),
    p95: round(quantile(0.95)),
    mean: round(mean),
    min: round(sorted[0]!)
  }
}

/**
 * Times `fn` per call, GPU work included: each call is followed by a readback,
 * as a frame on screen would be. Calls are timed in batches, because browsers
 * coarsen `performance.now()` to about 0.1 ms.
 */
export function measure(
  gl: WebGL2RenderingContext,
  fn: (i: number) => void
): Measurement {
  let i = 0
  for (let w = 0; w < WARMUP_CALLS; w++) fn(i++)
  sync(gl)

  const total: number[] = []
  const cpu: number[] = []
  for (let b = 0; b < BATCHES; b++) {
    let cpuSum = 0
    const start = performance.now()
    for (let k = 0; k < CALLS_PER_BATCH; k++) {
      const callStart = performance.now()
      fn(i++)
      cpuSum += performance.now() - callStart
      sync(gl)
    }
    total.push((performance.now() - start) / CALLS_PER_BATCH)
    cpu.push(cpuSum / CALLS_PER_BATCH)
  }
  return { total: stats(total), cpu: stats(cpu) }
}

/** Prints a result for `scripts/bench.js` to collect. */
export function report(
  name: string,
  value: Measurement | string | number
): void {
  console.log(`BENCH ${JSON.stringify({ name, value })}`)
}

export function createColormap(): Colormap {
  return new Colormap(
    [0, 2],
    [
      { r: 0, g: 0, b: 255 },
      { r: 255, g: 0, b: 0 }
    ]
  )
}

export function createOptions(
  overrides: Partial<StreamlineVisualiserOptions> = {}
): StreamlineVisualiserOptions {
  return {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 3,
    speedFactor: 0.2,
    fadeAmountPerSecond: 3,
    maxDisplacement: 1,
    maxAge: 2,
    ...overrides
  }
}

/** A vortex with a missing corner, so the missing-value paths run too. */
export function vortexImage(
  width: number,
  height: number,
  phase = 0
): VelocityImage {
  const u = new Float32Array(width * height)
  const v = new Float32Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x / width - 0.5
      const dy = y / height - 0.5
      const i = y * width + x
      const missing = dx > 0.35 && dy > 0.35
      u[i] = missing ? Number.NaN : -dy * 2 + Math.sin(phase + x * 0.05) * 0.2
      v[i] = missing ? Number.NaN : dx * 2
    }
  }
  return VelocityImage.fromComponents(u, v, width, height)
}

// MapLibre's Mercator prelude, as `CustomRenderMethodInput.shaderData` gives it.
export const mercatorShaderData: ProjectionShaderData = {
  variantName: 'mercator',
  vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
  define: '#define PROJECTION_MERCATOR'
}

/** The whole Mercator world fills the viewport, shifted by `offset` in clip x. */
export function worldProjection(offset = 0): ProjectionUniformData {
  const matrix = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1 + offset, 1, 0, 1]
  return {
    mainMatrix: matrix,
    fallbackMatrix: matrix,
    tileMercatorCoords: [0, 0, 1, 1],
    clippingPlane: [0, 0, 0, 0],
    projectionTransition: 0
  }
}

export function worldSpawnTable(size = 32): SpawnTable {
  const data = new Float32Array(4 * size * size)
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const x = (column + 0.5) / size
      const y = (row + 0.5) / size
      const lon = (x - 0.5) * 2 * Math.PI
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))
      data.set(
        [
          Math.cos(lat) * Math.cos(lon),
          Math.cos(lat) * Math.sin(lon),
          Math.sin(lat),
          1
        ],
        4 * (row * size + column)
      )
    }
  }
  return { width: size, height: size, data }
}

/** A global field with land patches, on a grid of `spacing` degrees. */
export function globalField(spacing = 0.5): RegularVelocityChunk {
  const nx = Math.round(360 / spacing)
  const ny = Math.round(180 / spacing) + 1
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx,
    ny,
    x0: -180 + spacing / 2,
    y0: 90,
    dx: spacing,
    dy: -spacing
  }
  const u = new Float32Array(nx * ny)
  const v = new Float32Array(nx * ny)
  for (let row = 0; row < ny; row++) {
    for (let column = 0; column < nx; column++) {
      const lon = grid.x0 + column * spacing
      const lat = 90 - row * spacing
      const land = Math.sin(lon * 0.05) * Math.cos(lat * 0.07) > 0.6
      u[row * nx + column] = land
        ? Number.NaN
        : 10 * Math.cos((lat * Math.PI) / 90)
      v[row * nx + column] = land
        ? Number.NaN
        : 4 * Math.sin((lon * Math.PI) / 45)
    }
  }
  return RegularVelocityChunk.fromComponents(grid, u, v)
}
