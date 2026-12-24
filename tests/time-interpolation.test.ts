import { expect, onTestFinished, test, vi } from 'vite-plus/test'
import type { CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl'
import { GeographicArrowLayer } from '@/geographic/arrow-layer'
import {
  GeographicArrowVisualiser,
  type GeographicArrowView
} from '@/geographic/arrow-visualiser'
import {
  CurvilinearGrid,
  CurvilinearVelocityField
} from '@/geographic/curvilinear-velocity-field'
import { GeographicStreamlineLayer } from '@/geographic/layer'
import type {
  ProjectionShaderData,
  ProjectionUniformData
} from '@/geographic/programs'
import {
  RegularVelocityChunk,
  type RegularGrid,
  type VelocityTextureField
} from '@/geographic/regular-velocity-chunk'
import { NestedVelocityField } from '@/geographic/velocity-field'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import { StreamlineStyle } from '@/render'
import { Colormap } from '@/utils/colormap'
import { globalField, worldSpawnTable } from './utils/geographic'
import {
  createParticleData,
  initialiseParticles,
  readBuffer,
  readParticles
} from './utils/particles'
import { trackResources } from './utils/resources'
import {
  createConstantVelocityImage,
  createVelocityImageFromFunction
} from './utils/velocity'
import { createVisualiser } from './utils/visualiser'

function createContext(width: number, height: number): WebGL2RenderingContext {
  const canvas = new OffscreenCanvas(width, height)
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false })
  if (!gl) throw new Error('Failed to create WebGL2 context.')
  return gl
}

function readCanvasPixel(
  gl: WebGL2RenderingContext,
  x: number,
  y: number
): Uint8Array {
  const pixel = new Uint8Array(4)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
  return pixel
}

function clearCanvas(gl: WebGL2RenderingContext): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
}

const mercatorShaderData: ProjectionShaderData = {
  variantName: 'mercator',
  vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
  define: '#define PROJECTION_MERCATOR'
}

function makeMercatorMatrix(
  west = 0,
  east = 1,
  north = 0,
  south = 1
): number[] {
  const sx = 2 / (east - west)
  const tx = -(east + west) / (east - west)
  const sy = -2 / (south - north)
  const ty = (south + north) / (south - north)
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1]
}

function makeProjection(matrix = makeMercatorMatrix()): ProjectionUniformData {
  return {
    mainMatrix: matrix,
    fallbackMatrix: matrix,
    tileMercatorCoords: [0, 0, 1, 1],
    clippingPlane: [0, 0, 0, 0],
    projectionTransition: 0
  }
}

function createRedBlueColormap(end = 20): Colormap {
  return new Colormap(
    [0, end],
    [
      { r: 0, g: 0, b: 255 },
      { r: 255, g: 0, b: 0 }
    ]
  )
}

function createGrayColormap(end = 2): Colormap {
  return new Colormap(
    [0, end],
    [
      { r: 0, g: 0, b: 0 },
      { r: 255, g: 255, b: 255 }
    ]
  )
}

function makeCurvilinearGrid(
  west = -10,
  east = 10,
  south = -10,
  north = 10,
  nx = 8,
  ny = 8
): CurvilinearGrid {
  const lon = new Float64Array(nx * ny)
  const lat = new Float64Array(nx * ny)
  for (let row = 0; row < ny; row++) {
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col
      const fx = col / (nx - 1)
      const fy = row / (ny - 1)
      // Slight curvature so it genuinely exercises curvilinear lookup/walk.
      lon[i] = west + (east - west) * fx
      lat[i] = south + (north - south) * fy + 0.5 * Math.sin(fx * Math.PI)
    }
  }
  return new CurvilinearGrid(nx, ny, lon, lat, { lookupSize: 64 })
}

function constantCurvilinearField(
  grid: CurvilinearGrid,
  uVal: number,
  vVal: number
): CurvilinearVelocityField {
  const n = grid.nx * grid.ny
  return new CurvilinearVelocityField(
    grid,
    new Float32Array(n).fill(uVal),
    new Float32Array(n).fill(vVal)
  )
}

function makeBoxSpawnTable(
  west: number,
  east: number,
  north: number,
  south: number,
  size = 16
) {
  const data = new Float32Array(4 * size * size)
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const x = west + ((east - west) * (col + 0.5)) / size
      const y = north + ((south - north) * (row + 0.5)) / size
      const lon = (x - 0.5) * 2 * Math.PI
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))
      data.set(
        [
          Math.cos(lat) * Math.cos(lon),
          Math.cos(lat) * Math.sin(lon),
          Math.sin(lat),
          1
        ],
        4 * (row * size + col)
      )
    }
  }
  return { width: size, height: size, data }
}

// =============================================================================
// Planar GPU Time Interpolation Tests
// =============================================================================

test('planar: blends particle advection and magnitude at t=0, 0.5, 1 with distinct encodings', async () => {
  const gl = createContext(32, 32)
  const { visualiser, internals } = await createVisualiser(gl, {
    width: 32,
    height: 32,
    numParticles: 1,
    colormap: createRedBlueColormap(2),
    velocityImage: null,
    options: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0,
      speedFactor: 0.5,
      speedExponent: 1,
      maxDisplacement: 100,
      maxAge: 10
    }
  })

  // Distinct encodings: fieldA has u=0.2 (range [0.2, 0.2]), fieldB has u=1.8 (range [1.8, 1.8])
  // Wait: also include a non-zero range so uScale != 0 and offsets differ!
  const fieldA = createVelocityImageFromFunction(16, 16, (x) =>
    x === 0 ? [0.2, 0] : [0.4, 0]
  )
  const fieldB = createVelocityImageFromFunction(16, 16, (x) =>
    x === 0 ? [1.2, 1.0] : [1.6, 1.2]
  )
  // At center (x=8, y=8): A = (0.4, 0), B = (1.6, 1.2).
  // Expected blended velocity at center:
  //   t = 0.0: (0.4, 0.0), speed = 0.4
  //   t = 0.5: (1.0, 0.6), speed = hypot(1.0, 0.6) ~= 1.166
  //   t = 1.0: (1.6, 1.2), speed = 2.0

  visualiser.setVelocityImages(fieldA, fieldB, 0, true)
  visualiser.start()

  const measureAtBlend = (t: number) => {
    visualiser.setVelocityBlend(t)
    initialiseParticles(
      internals,
      createParticleData(1, () => [0, 0, 0.01, 0]),
      0
    )
    clearCanvas(gl)
    visualiser.renderFrame(0.01)
    const { data } = readParticles(gl, internals, 1)
    const pixel = readCanvasPixel(gl, 16, 16)
    return {
      vx: data[2]!,
      vy: data[3]!,
      red: pixel[0]!,
      blue: pixel[2]!
    }
  }

  const r0 = measureAtBlend(0)
  const rHalf = measureAtBlend(0.5)
  const r1 = measureAtBlend(1)

  // Speed factor is 0.5, aspect ratio is 1.0 -> clip velocity = 0.5 * physical velocity.
  expect(r0.vx).toBeCloseTo(0.2, 2)
  expect(r0.vy).toBeCloseTo(0.0, 2)

  expect(rHalf.vx).toBeCloseTo(0.5, 2)
  expect(rHalf.vy).toBeCloseTo(0.3, 2)

  expect(r1.vx).toBeCloseTo(0.8, 2)
  expect(r1.vy).toBeCloseTo(0.6, 2)

  // Magnitude background: red increases monotonically from t=0 (speed 0.4) -> t=0.5 (1.17) -> t=1 (2.0).
  expect(r0.red).toBeLessThan(80)
  expect(r0.blue).toBeGreaterThan(175)
  expect(rHalf.red).toBeGreaterThan(120)
  expect(rHalf.red).toBeLessThan(180)
  expect(r1.red).toBeGreaterThan(240)
  expect(r1.blue).toBeLessThan(15)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar: blend clamping, validation, and uniform-only updates without uploads or particle reset', async () => {
  const gl = createContext(16, 16)
  const { visualiser, internals } = await createVisualiser(gl, {
    width: 16,
    height: 16,
    numParticles: 2,
    velocityImage: null,
    options: { speedFactor: 0.2, maxDisplacement: 100, maxAge: 10 }
  })

  const a = createConstantVelocityImage(16, 16, 1, 0)
  const b = createConstantVelocityImage(16, 16, 0, 1)

  expect(() => visualiser.setVelocityImages(a, b, Number.NaN, true)).toThrow(RangeError)
  expect(() => visualiser.setVelocityImages(a, b, Infinity, true)).toThrow(RangeError)
  expect(() => visualiser.setVelocityBlend(-Infinity)).toThrow(RangeError)

  visualiser.setVelocityImages(a, b, -0.5, true)
  expect(visualiser.velocityBlend).toBe(0)
  visualiser.setVelocityBlend(1.5)
  expect(visualiser.velocityBlend).toBe(1)

  visualiser.start()
  initialiseParticles(
    internals,
    createParticleData(2, i => [i === 0 ? -0.2 : 0.2, 0, 0.1, 0]),
    2.5
  )

  const texSubImage = vi.spyOn(gl, 'texSubImage2D')
  const texStorage = vi.spyOn(gl, 'texStorage2D')
  const bufferData = vi.spyOn(gl, 'bufferData')

  visualiser.setVelocityBlend(0.5)
  expect(visualiser.velocityBlend).toBe(0.5)
  visualiser.renderFrame(0.05)

  // Uniform-only update: zero texture uploads or buffer reallocations!
  expect(texSubImage).not.toHaveBeenCalled()
  expect(texStorage).not.toHaveBeenCalled()
  expect(bufferData).not.toHaveBeenCalled()

  // Particle ages advanced smoothly from 2.5 rather than being reset.
  const state = readParticles(gl, internals, 2)
  expect(state.ages[0]).toBeCloseTo(2.55, 2)
  expect(state.ages[1]).toBeCloseTo(2.55, 2)
  // Velocity at t=0.5 is (0.5, 0.5) * speedFactor(0.2) = (0.1, 0.1).
  expect(state.data[2]).toBeCloseTo(0.1, 2)
  expect(state.data[3]).toBeCloseTo(0.1, 2)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar: missing-value semantics follow nearest-in-time validity', async () => {
  const gl = createContext(32, 32)
  const { visualiser } = await createVisualiser(gl, {
    width: 32,
    height: 32,
    numParticles: 1,
    colormap: createGrayColormap(2),
    velocityImage: null,
    options: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0
    }
  })

  // Quadrants in image coordinates (row 0 = top / north):
  //   top-left (x<8, y<8):     both valid -> A=(0.5,0), B=(1.5,0)
  //   top-right (x>=8, y<8):   A valid (1.0,0), B missing
  //   bottom-left (x<8, y>=8): A missing, B valid (2.0,0)
  //   bottom-right:            both missing
  const fieldA = createVelocityImageFromFunction(16, 16, (x, y) => {
    if (x < 8 && y < 8) return [0.5, 0]
    if (x >= 8 && y < 8) return [1.0, 0]
    return [Number.NaN, Number.NaN]
  })
  const fieldB = createVelocityImageFromFunction(16, 16, (x, y) => {
    if (x < 8 && y < 8) return [1.5, 0]
    if (x < 8 && y >= 8) return [2.0, 0]
    return [Number.NaN, Number.NaN]
  })

  visualiser.setVelocityImages(fieldA, fieldB, 0, true)
  visualiser.start()

  // Note: readPixels y=0 is bottom (image row 15), y=24 is top (image row 3).
  const readQuadrants = (t: number) => {
    visualiser.setVelocityBlend(t)
    clearCanvas(gl)
    visualiser.renderFrame(0.01)
    return {
      bothValid: readCanvasPixel(gl, 8, 24),
      onlyA: readCanvasPixel(gl, 24, 24),
      onlyB: readCanvasPixel(gl, 8, 8),
      bothMissing: readCanvasPixel(gl, 24, 8)
    }
  }

  const q0 = readQuadrants(0)
  expect(q0.bothValid[3]).toBe(255)
  expect(q0.bothValid[0]).toBeCloseTo(64, -1) // speed 0.5 / 2 * 255
  expect(q0.onlyA[3]).toBe(255)
  expect(q0.onlyA[0]).toBeCloseTo(128, -1) // speed 1.0 / 2 * 255
  expect(q0.onlyB[3]).toBe(0)
  expect(q0.bothMissing[3]).toBe(0)

  const q25 = readQuadrants(0.25)
  expect(q25.bothValid[3]).toBe(255)
  expect(q25.bothValid[0]).toBeCloseTo(96, -1) // speed 0.75 / 2 * 255
  expect(q25.onlyA[3]).toBe(255) // nearest is A -> valid with vA
  expect(q25.onlyA[0]).toBeCloseTo(128, -1)
  expect(q25.onlyB[3]).toBe(0) // nearest is A -> missing
  expect(q25.bothMissing[3]).toBe(0)

  const q50 = readQuadrants(0.5)
  expect(q50.bothValid[3]).toBe(255)
  expect(q50.bothValid[0]).toBeCloseTo(128, -1) // speed 1.0 / 2 * 255
  expect(q50.onlyA[3]).toBe(0) // t >= 0.5 -> nearest is B (missing)
  expect(q50.onlyB[3]).toBe(255) // t >= 0.5 -> nearest is B (valid, speed 2.0)
  expect(q50.onlyB[0]).toBeGreaterThan(245)
  expect(q50.bothMissing[3]).toBe(0)

  const q100 = readQuadrants(1)
  expect(q100.bothValid[0]).toBeCloseTo(191, -1) // speed 1.5 / 2 * 255
  expect(q100.onlyA[3]).toBe(0)
  expect(q100.onlyB[3]).toBe(255)
  expect(q100.bothMissing[3]).toBe(0)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar: setVelocityTextures, interval slot reuse, transition back to single-field, and zero GPU leaks', async () => {
  const gl = createContext(16, 16)
  const { visualiser } = await createVisualiser(gl, {
    width: 16,
    height: 16,
    numParticles: 16,
    velocityImage: null,
    autoCleanup: false,
    options: {
      inflowSeeding: true,
      boundaryOverlay: true,
      adaptiveDensity: true
    }
  })

  const img0 = createConstantVelocityImage(16, 16, 0.5, 0)
  const img1 = createConstantVelocityImage(16, 16, 1.0, 0)
  const img2 = createConstantVelocityImage(16, 16, 1.5, 0)
  // Create caller-owned external textures before tracking visualiser resources.
  const texA = img0.toPlanarTexture(gl)
  const texB = img1.toPlanarTexture(gl)

  const resources = trackResources(gl)

  // Upload pair [img0, img1]
  visualiser.setVelocityImages(img0, img1, 0.5, true)
  visualiser.start()
  visualiser.renderFrame(0.05)

  // Shift interval to [img1, img2]: img1 is reused via slot swap (only 1 upload instead of 2).
  const uploadSpy = vi.spyOn(gl, 'texSubImage2D')
  visualiser.setVelocityImages(img1, img2, 0.25, false)
  expect(uploadSpy).toHaveBeenCalledTimes(1)
  visualiser.renderFrame(0.05)
  uploadSpy.mockRestore()

  // Transition back to single-field releases slot 1 mask resources cleanly.
  visualiser.setVelocityImage(img2, false)
  expect(visualiser.velocityBlend).toBe(0)
  visualiser.renderFrame(0.05)

  // External caller-owned texture pair: does not leak or delete caller textures.
  visualiser.setVelocityTextures(texA, img0, texB, img1, 0.5, false)
  visualiser.renderFrame(0.05)

  // Destruct frees all visualiser-owned GPU resources while keeping caller textures alive.
  visualiser.destruct()
  resources.expectDeleted()
  expect(gl.isTexture(texA)).toBe(true)
  expect(gl.isTexture(texB)).toBe(true)
  gl.deleteTexture(texA)
  gl.deleteTexture(texB)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

// =============================================================================
// Geographic Streamline GPU Time Interpolation Tests
// =============================================================================

test('geographic regular: blends velocity, invalidates stationary magnitude cache, and supports pre-uploaded scrubbing', async () => {
  const gl = createContext(64, 64)
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    64,
    64,
    32,
    {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0,
      particleSize: 2,
      speedFactor: 0.05,
      speedExponent: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 100,
      maxAge: 10
    }
  )
  onTestFinished(() => visualiser.destruct())

  await visualiser.initialise(createRedBlueColormap(20))

  // Field A: eastward 2 m/s (blue), Field B: northward 20 m/s (red).
  const chunkA = globalField(() => [2, 0], 10)
  const chunkB = globalField(() => [0, 20], 10)
  const chunkC = globalField(() => [-10, 0], 10)

  const texA = chunkA.createTexture(gl)
  const texB = chunkB.createTexture(gl)
  const texC = chunkC.createTexture(gl)
  onTestFinished(() => {
    gl.deleteTexture(texA)
    gl.deleteTexture(texB)
    gl.deleteTexture(texC)
  })

  const fieldA: VelocityTextureField = {
    grid: chunkA.grid,
    texture: texA,
    maxVelocity: [2, 0]
  }
  const fieldB: VelocityTextureField = {
    grid: chunkB.grid,
    texture: texB,
    maxVelocity: [0, 20]
  }
  const fieldC: VelocityTextureField = {
    grid: chunkC.grid,
    texture: texC,
    maxVelocity: [10, 0]
  }

  visualiser.setVelocityFields(fieldA, fieldB, 0, true)
  await visualiser.prepare(mercatorShaderData)
  visualiser.start()

  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // Render stationary frames while scrubbing only via setVelocityBlend.
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const pixelAt0 = readCanvasPixel(gl, 32, 32)
  expect(pixelAt0[2]).toBeGreaterThan(200) // blue at speed 2
  expect(pixelAt0[0]).toBeLessThan(50)

  // Spy on texture uploads during scrubbing across [A, B] and swapping to [B, C].
  const uploadSpy = vi.spyOn(gl, 'texSubImage2D')

  visualiser.setVelocityBlend(0.5)
  clearCanvas(gl)
  visualiser.setView(view) // stationary camera — cache MUST invalidate!
  visualiser.renderFrame(1 / 60)
  const pixelAtHalf = readCanvasPixel(gl, 32, 32)
  // Speed at t=0.5 is hypot(1, 10) ~= 10.05 -> midpoint purple (~128, 0, ~128).
  expect(pixelAtHalf[0]).toBeGreaterThan(100)
  expect(pixelAtHalf[0]).toBeLessThan(160)
  expect(pixelAtHalf[2]).toBeGreaterThan(100)
  expect(pixelAtHalf[2]).toBeLessThan(160)

  visualiser.setVelocityBlend(1)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const pixelAt1 = readCanvasPixel(gl, 32, 32)
  expect(pixelAt1[0]).toBeGreaterThan(240) // red at speed 20
  expect(pixelAt1[2]).toBeLessThan(15)

  // Check particle velocities at t=0.5 (east = 1, north = 10 -> positive u and v, v ~= 10 * u).
  visualiser.setVelocityBlend(0.5)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const internals = visualiser as unknown as {
    outputBuffers: { data: WebGLBuffer }
  }
  const particleData = readBuffer(gl, internals.outputBuffers.data, 32 * 4)
  let checkedParticles = 0
  for (let i = 0; i < 32; i++) {
    const vx = particleData[4 * i + 2]!
    const vy = particleData[4 * i + 3]!
    if (vx === 0 && vy === 0) continue
    expect(vx).toBeGreaterThan(0)
    expect(vy).toBeGreaterThan(vx * 8)
    checkedParticles++
  }
  expect(checkedParticles).toBeGreaterThan(0)

  // Swap pre-uploaded forecast pair [B, C] -> ZERO texture uploads!
  visualiser.setVelocityFields(fieldB, fieldC, 1, false)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const pixelAtC = readCanvasPixel(gl, 32, 32)
  expect(pixelAtC[0]).toBeGreaterThan(100)
  expect(pixelAtC[0]).toBeLessThan(160)
  expect(uploadSpy).not.toHaveBeenCalled()

  // Transition back to single-field cleanly.
  visualiser.setVelocityField(fieldA, false)
  await visualiser.prepare(mercatorShaderData)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const pixelSingle = readCanvasPixel(gl, 32, 32)
  expect(pixelSingle[2]).toBeGreaterThan(200)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('geographic regular: missing-value semantics and CPU chunk interval texture reuse', async () => {
  const gl = createContext(64, 64)
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    64,
    64,
    16,
    {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0,
      particleSize: 2,
      speedFactor: 0.02,
      speedExponent: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 100,
      maxAge: 5
    }
  )
  onTestFinished(() => visualiser.destruct())

  await visualiser.initialise(createGrayColormap(20))

  // Western hemisphere (lon < 0): A valid (10), B missing.
  // Eastern hemisphere (lon >= 0): A missing, B valid (20).
  const chunkA = globalField(
    lon => (lon < 0 ? [10, 0] : [Number.NaN, Number.NaN]),
    10
  )
  const chunkB = globalField(
    lon => (lon >= 0 ? [20, 0] : [Number.NaN, Number.NaN]),
    10
  )
  const chunkC = globalField(() => [5, 0], 10)

  visualiser.setVelocityFields(chunkA, chunkB, 0.25, true)
  await visualiser.prepare(mercatorShaderData)
  visualiser.start()

  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // t = 0.25: west (x=16) valid with speed 10 (~128), east (x=48) missing (alpha=0).
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const west25 = readCanvasPixel(gl, 16, 32)
  const east25 = readCanvasPixel(gl, 48, 32)
  expect(west25[3]).toBe(255)
  expect(west25[0]).toBeGreaterThan(110)
  expect(west25[0]).toBeLessThan(145)
  expect(east25[3]).toBe(0)

  // t = 0.5: west becomes missing (alpha=0), east becomes valid with speed 20 (~255).
  visualiser.setVelocityBlend(0.5)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const west50 = readCanvasPixel(gl, 16, 32)
  const east50 = readCanvasPixel(gl, 48, 32)
  expect(west50[3]).toBe(0)
  expect(east50[3]).toBe(255)
  expect(east50[0]).toBeGreaterThan(240)

  // Shifting [chunkA, chunkB] -> [chunkB, chunkC] reuses chunkB's GPU texture (only 1 upload for chunkC).
  const texSubSpy = vi.spyOn(gl, 'texSubImage2D')
  visualiser.setVelocityFields(chunkB, chunkC, 0.5, false)
  expect(texSubSpy).toHaveBeenCalledTimes(1)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('geographic curvilinear & nested: blends shared-grid curvilinear and nested fields within 16 texture units', async () => {
  const gl = createContext(64, 64)
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    64,
    64,
    32,
    {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0,
      particleSize: 2,
      speedFactor: 0.02,
      speedExponent: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 100,
      maxAge: 5,
      inflowSeeding: true,
      viewportBuffer: true
    }
  )
  onTestFinished(() => visualiser.destruct())

  await visualiser.initialise(createRedBlueColormap(20))

  const grid = makeCurvilinearGrid(-10, 10, -10, 10, 8, 8)
  const curvA = constantCurvilinearField(grid, 0, 0)
  const curvB = constantCurvilinearField(grid, 20, 0)
  const curvC = constantCurvilinearField(grid, 10, 0)

  // View centred over [-10, 10] lon x [-10, 10] lat.
  const west = -10 / 360 + 0.5
  const east = 10 / 360 + 0.5
  const mercY = (lat: number) =>
    0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)
  const north = mercY(10)
  const south = mercY(-10)
  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(makeMercatorMatrix(west, east, north, south)),
    metresPerPixel: 5_000,
    spawnTable: makeBoxSpawnTable(west, east, north, south, 16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // 1. Shared-grid curvilinear blending.
  visualiser.setVelocityFields(curvA, curvB, 0, true)
  await visualiser.prepare(mercatorShaderData)
  visualiser.start()

  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  expect(readCanvasPixel(gl, 32, 32)[2]).toBeGreaterThan(240) // blue at t=0

  visualiser.setVelocityBlend(0.5)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const midPixel = readCanvasPixel(gl, 32, 32)
  expect(midPixel[0]).toBeGreaterThan(100)
  expect(midPixel[0]).toBeLessThan(155)
  expect(midPixel[2]).toBeGreaterThan(100)
  expect(midPixel[2]).toBeLessThan(155)

  visualiser.setVelocityBlend(1)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  expect(readCanvasPixel(gl, 32, 32)[0]).toBeGreaterThan(240) // red at t=1

  // 2. Nested fields ([curvilinear, regular] blended with [curvilinear, regular])
  // exercises all 16 texture units in geo_particle.vert.glsl!
  const outerGrid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 8,
    ny: 8,
    x0: -20,
    y0: 20,
    dx: 5,
    dy: -5
  }
  const outerA = RegularVelocityChunk.fromComponents(
    outerGrid,
    new Float32Array(64).fill(2),
    new Float32Array(64).fill(0)
  )
  const outerB = RegularVelocityChunk.fromComponents(
    outerGrid,
    new Float32Array(64).fill(18),
    new Float32Array(64).fill(0)
  )
  const nestedA = new NestedVelocityField([curvB, outerA])
  const nestedB = new NestedVelocityField([curvC, outerB])

  visualiser.setVelocityFields(nestedA, nestedB, 0.5, false)
  await visualiser.prepare(mercatorShaderData)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  // Inside inner grid: blend(20, 10, 0.5) = 15 -> red ~191, blue ~64.
  const nestedPixel = readCanvasPixel(gl, 32, 32)
  expect(nestedPixel[0]).toBeGreaterThan(165)
  expect(nestedPixel[0]).toBeLessThan(215)

  // Mismatched CurvilinearGrid instances are rejected cleanly without disrupting state.
  const otherGrid = makeCurvilinearGrid(-10, 10, -10, 10, 8, 8)
  const otherCurv = constantCurvilinearField(otherGrid, 5, 0)
  expect(() => visualiser.setVelocityFields(curvA, otherCurv, 0.5, false)).toThrow(
    /CurvilinearGrid/
  )
  expect(() => visualiser.setVelocityFields(curvA, nestedB, 0.5, false)).toThrow(
    /same number of slots/
  )
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

// =============================================================================
// GeographicArrowVisualiser & Layer Tests
// =============================================================================

test('geographic arrow visualiser: blends velocity speed and colour on the GPU', async () => {
  const gl = createContext(128, 128)
  const visualiser = new GeographicArrowVisualiser(gl, 128, 128, {
    spacingPx: 32,
    minLengthPx: 14,
    maxLengthPx: 14,
    strokeWidthPx: 4,
    minSpeed: 0.01,
    maxSpeed: 20
  })
  onTestFinished(() => visualiser.destruct())

  visualiser.initialise(createRedBlueColormap(20))

  const fieldA = globalField(() => [1, 0], 10)
  const fieldB = globalField(() => [20, 0], 10)
  visualiser.setVelocityFields(fieldA, fieldB, 0)
  await visualiser.prepareProjection(mercatorShaderData)

  const view: GeographicArrowView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    zoom: 1,
    pixelRatio: 1,
    metresPerPixel: 40_000,
    worldCopies: [0, 0]
  }

  const measureArrowRGB = (t: number) => {
    visualiser.setVelocityBlend(t)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    visualiser.setView(view)
    visualiser.renderFrame()
    const pixels = new Uint8Array(128 * 128 * 4)
    gl.readPixels(0, 0, 128, 128, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    let rSum = 0
    let bSum = 0
    let count = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3]! > 200) {
        rSum += pixels[i]!
        bSum += pixels[i + 2]!
        count++
      }
    }
    return { count, avgR: rSum / count, avgB: bSum / count }
  }

  const m0 = measureArrowRGB(0)
  const mHalf = measureArrowRGB(0.5)
  const m1 = measureArrowRGB(1)

  expect(m0.count).toBeGreaterThan(20)
  expect(m0.avgB).toBeGreaterThan(200)
  expect(m0.avgR).toBeLessThan(40)

  expect(mHalf.count).toBeGreaterThan(20)
  expect(mHalf.avgR).toBeGreaterThan(100)
  expect(mHalf.avgR).toBeLessThan(170)

  expect(m1.count).toBeGreaterThan(20)
  expect(m1.avgR).toBeGreaterThan(230)
  expect(m1.avgB).toBeLessThan(30)

  // Transition back to single-field cleanly.
  visualiser.setVelocityField(fieldA)
  await visualiser.prepareProjection(mercatorShaderData)
  expect(visualiser.velocityBlend).toBe(0)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('layers: GeographicStreamlineLayer and GeographicArrowLayer forward setVelocityFields and setVelocityBlend', async () => {
  const gl = createContext(64, 64)
  const repaint = vi.fn()
  const mockMap = {
    getCanvas: () => ({ clientWidth: 64, clientHeight: 64 }),
    getZoom: () => 1,
    on: vi.fn(),
    off: vi.fn(),
    triggerRepaint: repaint,
    unproject: ([x, y]: [number, number]) => ({
      lng: (x / 64 - 0.5) * 360,
      lat: (0.5 - y / 64) * 120,
      distanceTo: () => 40_000
    }),
    project: () => ({ x: 32, y: 32 })
  } as unknown as MapLibreMap

  const fieldA = globalField(() => [2, 0], 30)
  const fieldB = globalField(() => [18, 0], 30)

  // GeographicStreamlineLayer: set fields before onAdd, then scrub blend after init.
  const streamlineLayer = new GeographicStreamlineLayer('sl-blend', {
    numParticles: 16,
    colormap: createRedBlueColormap(20),
    visualiserOptions: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 0.05,
      fadeAmountPerSecond: 1,
      maxDisplacement: 1,
      maxAge: 5
    }
  })
  streamlineLayer.setVelocityFields(fieldA, fieldB, 0.25)
  streamlineLayer.onAdd(mockMap, gl)
  await streamlineLayer.waitForInitialisation()
  expect(streamlineLayer.visualiser?.velocityBlend).toBe(0.25)

  repaint.mockClear()
  streamlineLayer.setVelocityBlend(0.75)
  expect(streamlineLayer.visualiser?.velocityBlend).toBe(0.75)
  expect(repaint).toHaveBeenCalled()
  streamlineLayer.onRemove()

  // GeographicArrowLayer: set fields and scrub blend.
  const arrowLayer = new GeographicArrowLayer('arrow-blend', {
    colormap: createRedBlueColormap(20)
  })
  arrowLayer.setVelocityFields(fieldA, fieldB, 0.4)
  arrowLayer.onAdd(mockMap, gl)
  expect(arrowLayer.visualiser?.velocityBlend).toBe(0.4)

  repaint.mockClear()
  arrowLayer.setVelocityBlend(0.9)
  expect(arrowLayer.visualiser?.velocityBlend).toBe(0.9)
  expect(repaint).toHaveBeenCalled()

  // Render once to ensure no errors through the layer path.
  const args = {
    shaderData: mercatorShaderData,
    defaultProjectionData: makeProjection()
  } as unknown as CustomRenderMethodInput
  arrowLayer.render(gl, args)
  arrowLayer.onRemove()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

// =============================================================================
// Regression Tests (Substepping, Distinct Grids, Density/Calm, Edge Cases, Leaks)
// =============================================================================

test('geographic regular: substepping (numSubSteps >= 2) preserves secondary velocity texture', async () => {
  const gl = createContext(64, 64)
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    64,
    64,
    64,
    {
      style: StreamlineStyle.ParticlesOnly,
      particleSize: 2,
      speedFactor: 0.2,
      speedExponent: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 1,
      maxAge: 10
    }
  )
  onTestFinished(() => visualiser.destruct())

  await visualiser.initialise(createRedBlueColormap(20))

  // Field A: calm (0, 0). Field B: pure northward (0, 20).
  // At t = 0.5, blended velocity is pure northward (0, 10) everywhere.
  // With maxDisplacement=1, speedFactor=0.2, height=64, dt=0.05 triggers multiple substeps;
  // substeps 1..N-1 must still sample velocityTextureTo rather than particleTexture.
  const chunkA = globalField(() => [0, 0], 15)
  const chunkB = globalField(() => [0, 20], 15)
  visualiser.setVelocityFields(chunkA, chunkB, 0.5, true)
  await visualiser.prepare(mercatorShaderData)
  visualiser.start()

  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // First frame spawns particles; second frame advances them across multiple substeps
  // (dtMin ~= 0.0625s -> dt = 0.2s executes 4 substeps).
  visualiser.setView(view)
  visualiser.renderFrame(0.2)
  visualiser.setView(view)
  visualiser.renderFrame(0.2)

  const internals = visualiser as unknown as {
    dtMin: number
    outputBuffers: { data: WebGLBuffer }
  }
  expect(internals.dtMin).toBeLessThan(0.1)

  const particleData = readBuffer(gl, internals.outputBuffers.data, 64 * 4)
  let active = 0
  for (let i = 0; i < 64; i++) {
    const vx = particleData[4 * i + 2]!
    const vy = particleData[4 * i + 3]!
    if (vx === 0 && vy === 0) continue
    expect(Math.abs(vx)).toBeLessThan(1e-3)
    expect(vy).toBeGreaterThan(0)
    active++
  }
  expect(active).toBeGreaterThan(10)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('geographic regular: distinct grids switch outside_box, inflowSeeding, and boundaryOverlay across t=0.5', async () => {
  const gl = createContext(128, 128)
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    128,
    128,
    32,
    {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleOverlayOpacity: 0,
      boundaryOverlay: true,
      inflowSeeding: true,
      particleSize: 2,
      speedFactor: 0.05,
      speedExponent: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 100,
      maxAge: 5
    }
  )
  onTestFinished(() => visualiser.destruct())

  await visualiser.initialise(createRedBlueColormap(20))

  // Box A (west-north): lon [-60, -10], lat [10, 50], dy < 0 (north-to-south), speed 2 (blue).
  const gridA: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 10,
    ny: 8,
    x0: -57.5,
    y0: 47.5,
    dx: 5,
    dy: -5
  }
  // Box B (east-south): lon [10, 60], lat [-50, -10], dy > 0 (south-to-north), speed 20 (red).
  const gridB: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 10,
    ny: 8,
    x0: 12.5,
    y0: -47.5,
    dx: 5,
    dy: 5
  }
  const chunkA = RegularVelocityChunk.fromComponents(
    gridA,
    new Float32Array(80).fill(2),
    new Float32Array(80).fill(0)
  )
  const chunkB = RegularVelocityChunk.fromComponents(
    gridB,
    new Float32Array(80).fill(0),
    new Float32Array(80).fill(20)
  )

  const lonToX = (lon: number) => Math.round(((lon + 180) / 360) * 128)
  const latToY = (lat: number) => {
    const mercY =
      0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)
    // readPixels y=0 is bottom (mercY=1), y=127 is top (mercY=0).
    return Math.round((1 - mercY) * 128)
  }

  visualiser.setVelocityFields(chunkA, chunkB, 0.25, true)
  await visualiser.prepare(mercatorShaderData)
  visualiser.start()

  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // t = 0.25 (< 0.5): active box is A (blue inside A, transparent inside B).
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const inA_25 = readCanvasPixel(gl, lonToX(-35), latToY(30))
  const inB_25 = readCanvasPixel(gl, lonToX(35), latToY(-30))
  expect(inA_25[3]).toBe(255)
  expect(inA_25[2]).toBeGreaterThan(200)
  expect(inB_25[3]).toBe(0)

  // t = 0.75 (>= 0.5): active box switches to B (transparent inside A, red inside B).
  visualiser.setVelocityBlend(0.75)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  const inA_75 = readCanvasPixel(gl, lonToX(-35), latToY(30))
  const inB_75 = readCanvasPixel(gl, lonToX(35), latToY(-30))
  expect(inA_75[3]).toBe(0)
  expect(inB_75[3]).toBe(255)
  expect(inB_75[0]).toBeGreaterThan(230)

  // Wrapping vs non-wrapping pair: global wrapping from, bounded non-wrapping to.
  const globalA = globalField(() => [2, 0], 15)
  visualiser.setVelocityFields(globalA, chunkB, 0.25, true)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  expect(readCanvasPixel(gl, lonToX(-120), latToY(0))[3]).toBe(255)

  visualiser.setVelocityBlend(0.75)
  clearCanvas(gl)
  visualiser.setView(view)
  visualiser.renderFrame(1 / 60)
  expect(readCanvasPixel(gl, lonToX(-120), latToY(0))[3]).toBe(0)
  expect(readCanvasPixel(gl, lonToX(35), latToY(-30))[3]).toBe(255)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar & geographic: adaptiveDensity and spawn mask reset on t=0.5 crossing and calm-to-flowing transitions', async () => {
  // 1. Planar visualiser: calm (0,0) -> flowing (1,0)
  const planarGl = createContext(32, 32)
  const { visualiser: planar, internals: planarInternals } = await createVisualiser(
    planarGl,
    {
      width: 32,
      height: 32,
      numParticles: 16,
      velocityImage: null,
      options: { adaptiveDensity: true, speedFactor: 0.2, maxAge: 5 }
    }
  )
  const calmImg = createConstantVelocityImage(16, 16, 0, 0)
  const flowImg = createConstantVelocityImage(16, 16, 1, 0)
  planar.setVelocityImages(calmImg, flowImg, 0, true)
  planar.start()
  planar.renderFrame(0.05)

  const planarDensity = (
    planarInternals as unknown as { density: { reset: () => void } }
  ).density
  const planarResetSpy = vi.spyOn(planarDensity, 'reset')

  planar.setVelocityBlend(0.25) // leaves t=0 -> must reset
  expect(planarResetSpy).toHaveBeenCalledTimes(1)
  planar.setVelocityBlend(0.35) // stays in (0, 0.5) -> no reset
  expect(planarResetSpy).toHaveBeenCalledTimes(1)
  planar.setVelocityBlend(0.5) // crosses 0.5 -> must reset
  expect(planarResetSpy).toHaveBeenCalledTimes(2)
  planar.setVelocityBlend(1) // enters t=1 -> must reset
  expect(planarResetSpy).toHaveBeenCalledTimes(3)
  planar.setVelocityBlend(0.75) // leaves t=1 -> must reset
  expect(planarResetSpy).toHaveBeenCalledTimes(4)

  // 2. Geographic visualiser: calm (0,0) -> flowing (10,0) with adaptiveDensity
  const geoGl = createContext(64, 64)
  const geo = new GeographicStreamlineVisualiser(geoGl, 64, 64, 32, {
    style: StreamlineStyle.ParticlesOnly,
    adaptiveDensity: true,
    particleSize: 2,
    speedFactor: 0.05,
    speedExponent: 1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 100,
    maxAge: 5
  })
  onTestFinished(() => geo.destruct())

  await geo.initialise(createRedBlueColormap(20))
  const calmChunk = globalField(() => [0, 0], 15)
  const flowChunk = globalField(() => [10, 0], 15)
  geo.setVelocityFields(calmChunk, flowChunk, 0, true)
  await geo.prepare(mercatorShaderData)
  geo.start()

  const view: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }

  // Render at t = 0 (calm everywhere -> spawn pyramid has zero wet cells).
  geo.setView(view)
  geo.renderFrame(1 / 60)

  const geoInternals = geo as unknown as {
    density: { reset: () => void }
    isSpawnPyramidStale: boolean
    outputBuffers: { data: WebGLBuffer }
  }
  const geoResetSpy = vi.spyOn(geoInternals.density, 'reset')
  expect(geoInternals.isSpawnPyramidStale).toBe(false)

  // Scrubbing 0 -> 0.25 must invalidate spawn pyramid AND reset density so particles spawn.
  geo.setVelocityBlend(0.25)
  expect(geoInternals.isSpawnPyramidStale).toBe(true)
  expect(geoResetSpy).toHaveBeenCalledTimes(1)

  geo.setView(view)
  geo.renderFrame(1 / 60)
  const data = readBuffer(geoGl, geoInternals.outputBuffers.data, 32 * 4)
  let spawned = 0
  for (let i = 0; i < 32; i++) {
    if (data[4 * i + 2]! > 0) spawned++
  }
  expect(spawned).toBeGreaterThan(0)

  // Staying inside (0, 0.5) does not reset; crossing 0.5, entering 1, leaving 1 all reset.
  geo.setVelocityBlend(0.35)
  expect(geoResetSpy).toHaveBeenCalledTimes(1)
  geo.setVelocityBlend(0.5)
  expect(geoResetSpy).toHaveBeenCalledTimes(2)
  geo.setVelocityBlend(1)
  expect(geoResetSpy).toHaveBeenCalledTimes(3)
  geo.setVelocityBlend(0.75)
  expect(geoResetSpy).toHaveBeenCalledTimes(4)
  expect(geoGl.getError()).toBe(geoGl.NO_ERROR)
})

test('edge cases: single-field blend no-op, reverse slide, same-field pair, mixed fields, 2-slot curvilinear nested, and geographic GPU leak checks', async () => {
  // 1. Planar: single-field setVelocityBlend is a no-op, reverse slide & same-field reuse textures.
  const pGl = createContext(16, 16)
  const { visualiser: planar } = await createVisualiser(pGl, {
    width: 16,
    height: 16,
    numParticles: 8,
    velocityImage: null
  })
  const i0 = createConstantVelocityImage(16, 16, 0.2, 0)
  const i1 = createConstantVelocityImage(16, 16, 0.6, 0)
  const i2 = createConstantVelocityImage(16, 16, 1.0, 0)

  planar.setVelocityImage(i0, true)
  expect(() => planar.setVelocityBlend(Number.NaN)).toThrow(RangeError)
  planar.setVelocityBlend(0.5)
  expect(planar.velocityBlend).toBe(0)

  // Reverse slide: [i1, i2] -> [i0, i1] reuses i1 (1 upload).
  planar.setVelocityImages(i1, i2, 0.5, false)
  const pUpload = vi.spyOn(pGl, 'texSubImage2D')
  planar.setVelocityImages(i0, i1, 0.5, false)
  expect(pUpload).toHaveBeenCalledTimes(1)

  // Same-field pairs [i0, i0] and [i1, i1] reuse existing texture with 0 uploads.
  pUpload.mockClear()
  planar.setVelocityImages(i0, i0, 0.5, false)
  expect(pUpload).toHaveBeenCalledTimes(0)
  planar.setVelocityImages(i0, i1, 0.5, false)
  pUpload.mockClear()
  planar.setVelocityImages(i1, i1, 0.5, false)
  expect(pUpload).toHaveBeenCalledTimes(0)
  pUpload.mockRestore()

  // 2. Layers: single-field setVelocityBlend triggers no repaint and keeps blend at 0.
  const lGl = createContext(32, 32)
  const repaint = vi.fn()
  const mockMap = {
    getCanvas: () => ({ clientWidth: 32, clientHeight: 32 }),
    getZoom: () => 1,
    on: vi.fn(),
    off: vi.fn(),
    triggerRepaint: repaint,
    unproject: ([x, y]: [number, number]) => ({
      lng: (x / 32 - 0.5) * 360,
      lat: (0.5 - y / 32) * 120,
      distanceTo: () => 40_000
    }),
    project: () => ({ x: 16, y: 16 })
  } as unknown as MapLibreMap
  const c0 = globalField(() => [2, 0], 30)
  const c1 = globalField(() => [10, 0], 30)
  const c2 = globalField(() => [18, 0], 30)

  const slLayer = new GeographicStreamlineLayer('sl-noop', {
    numParticles: 8,
    colormap: createRedBlueColormap(20),
    visualiserOptions: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 0.05,
      fadeAmountPerSecond: 1,
      maxDisplacement: 1,
      maxAge: 5
    }
  })
  slLayer.setVelocityField(c0)
  slLayer.onAdd(mockMap, lGl)
  await slLayer.waitForInitialisation()
  repaint.mockClear()
  expect(() => slLayer.setVelocityBlend(Number.NaN)).toThrow(RangeError)
  slLayer.setVelocityBlend(0.5)
  expect(slLayer.visualiser?.velocityBlend).toBe(0)
  expect(repaint).not.toHaveBeenCalled()
  slLayer.onRemove()

  const arrLayer = new GeographicArrowLayer('arr-noop', {
    colormap: createRedBlueColormap(20)
  })
  arrLayer.setVelocityField(c0)
  arrLayer.onAdd(mockMap, lGl)
  repaint.mockClear()
  expect(() => arrLayer.setVelocityBlend(Infinity)).toThrow(RangeError)
  arrLayer.setVelocityBlend(0.5)
  expect(arrLayer.visualiser?.velocityBlend).toBe(0)
  expect(repaint).not.toHaveBeenCalled()
  arrLayer.onRemove()

  // 3. GeographicStreamlineVisualiser: reverse slide, same-field pair, mixed VelocityTextureField + RegularVelocityChunk,
  //    2-slot [curvilinear, curvilinear] nested field (units 6..13), and GPU resource leak check.
  const gGl = createContext(64, 64)
  const externalTex = c0.createTexture(gGl)
  const externalField: VelocityTextureField = {
    grid: c0.grid,
    texture: externalTex,
    maxVelocity: [2, 0]
  }
  const geoResources = trackResources(gGl)

  const geoVis = new GeographicStreamlineVisualiser(gGl, 64, 64, 16, {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleOverlayOpacity: 0,
    adaptiveDensity: true,
    boundaryOverlay: true,
    inflowSeeding: true,
    viewportBuffer: true,
    particleSize: 2,
    speedFactor: 0.05,
    speedExponent: 1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 100,
    maxAge: 5
  })
  await geoVis.initialise(createRedBlueColormap(20))

  // Single-field blend no-op
  geoVis.setVelocityField(c0, true)
  geoVis.setVelocityBlend(0.5)
  expect(geoVis.velocityBlend).toBe(0)

  // Reverse slide [c1, c2] -> [c0, c1] (1 upload) and same-field [c0, c0] (0 uploads).
  geoVis.setVelocityFields(c1, c2, 0.5, false)
  const gUpload = vi.spyOn(gGl, 'texSubImage2D')
  geoVis.setVelocityFields(c0, c1, 0.5, false)
  expect(gUpload).toHaveBeenCalledTimes(1)
  gUpload.mockClear()
  geoVis.setVelocityFields(c0, c0, 0.5, false)
  expect(gUpload).toHaveBeenCalledTimes(0)
  gUpload.mockRestore()

  // Mixed VelocityTextureField + RegularVelocityChunk
  geoVis.setVelocityFields(externalField, c2, 0.5, false)
  await geoVis.prepare(mercatorShaderData)
  geoVis.start()
  const worldView: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    metresPerPixel: 40_000,
    spawnTable: worldSpawnTable(16),
    worldCopies: [0, 0],
    cameraChanged: false
  }
  clearCanvas(gGl)
  geoVis.setView(worldView)
  geoVis.renderFrame(1 / 60)
  const mixedPixel = readCanvasPixel(gGl, 32, 32)
  // Speed = mix(2, 18, 0.5) = 10 -> midpoint purple.
  expect(mixedPixel[0]).toBeGreaterThan(100)
  expect(mixedPixel[0]).toBeLessThan(155)

  // 2-slot [curvilinear, curvilinear] blended nested field (uses units 6..13!).
  const innerGrid = makeCurvilinearGrid(-5, 5, -5, 5, 6, 6)
  const outerGrid = makeCurvilinearGrid(-15, 15, -15, 15, 6, 6)
  const nestedCurvA = new NestedVelocityField([
    constantCurvilinearField(innerGrid, 2, 0),
    constantCurvilinearField(outerGrid, 0, 0)
  ])
  const nestedCurvB = new NestedVelocityField([
    constantCurvilinearField(innerGrid, 18, 0),
    constantCurvilinearField(outerGrid, 20, 0)
  ])
  geoVis.setVelocityFields(nestedCurvA, nestedCurvB, 0.5, false)
  await geoVis.prepare(mercatorShaderData)

  const west = -15 / 360 + 0.5
  const east = 15 / 360 + 0.5
  const mercY = (lat: number) =>
    0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)
  const north = mercY(15)
  const south = mercY(-15)
  const nestedView: GeographicView = {
    shaderData: mercatorShaderData,
    projectionData: makeProjection(makeMercatorMatrix(west, east, north, south)),
    metresPerPixel: 5_000,
    spawnTable: makeBoxSpawnTable(west, east, north, south, 16),
    worldCopies: [0, 0],
    cameraChanged: false
  }
  clearCanvas(gGl)
  geoVis.setView(nestedView)
  geoVis.renderFrame(1 / 60)
  const curvNestedPixel = readCanvasPixel(gGl, 32, 32)
  expect(curvNestedPixel[0]).toBeGreaterThan(100)
  expect(curvNestedPixel[0]).toBeLessThan(155)
  expect(gGl.getError()).toBe(gGl.NO_ERROR)

  geoVis.destruct()
  geoResources.expectDeleted()
  expect(gGl.isTexture(externalTex)).toBe(true)
  gGl.deleteTexture(externalTex)

  // 4. GeographicArrowVisualiser: single-field blend no-op, mixed field, and GPU leak check.
  const aGl = createContext(64, 64)
  const arrowExternalTex = c0.createTexture(aGl)
  const arrowExternalField: VelocityTextureField = {
    grid: c0.grid,
    texture: arrowExternalTex,
    maxVelocity: [2, 0]
  }
  const arrowResources = trackResources(aGl)

  const arrowVis = new GeographicArrowVisualiser(aGl, 64, 64)
  arrowVis.initialise(createRedBlueColormap(20))
  arrowVis.setVelocityField(c0)
  arrowVis.setVelocityBlend(0.5)
  expect(arrowVis.velocityBlend).toBe(0)

  arrowVis.setVelocityFields(arrowExternalField, c2, 0.5)
  await arrowVis.prepareProjection(mercatorShaderData)
  arrowVis.setView({
    shaderData: mercatorShaderData,
    projectionData: makeProjection(),
    zoom: 1,
    pixelRatio: 1,
    metresPerPixel: 40_000,
    worldCopies: [0, 0]
  })
  arrowVis.renderFrame()
  expect(aGl.getError()).toBe(aGl.NO_ERROR)

  arrowVis.destruct()
  arrowResources.expectDeleted()
  expect(aGl.isTexture(arrowExternalTex)).toBe(true)
  aGl.deleteTexture(arrowExternalTex)
})

test('performance paths: prepareBlended pre-warm, perimeter throttle, and maxVelocity memoisation', async () => {
  const gl = createContext(32, 32)
  const { visualiser } = await createVisualiser(gl, {
    width: 32,
    height: 32,
    numParticles: 16,
    velocityImage: null,
    options: { inflowSeeding: true, speedFactor: 0.2, maxAge: 5 }
  })
  await visualiser.prepareBlended()

  const imgA = createConstantVelocityImage(16, 16, 1, 0)
  const imgB = createConstantVelocityImage(16, 16, 0, 1)
  visualiser.setVelocityImages(imgA, imgB, 0.2, true)
  visualiser.start()
  visualiser.renderFrame(1 / 60)

  const internals = visualiser as unknown as { isPerimeterTreeStale: boolean }
  expect(internals.isPerimeterTreeStale).toBe(false)

  // Small delta (< 0.05, same coverage side) keeps perimeter tree cached.
  visualiser.setVelocityBlend(0.22)
  expect(internals.isPerimeterTreeStale).toBe(false)

  // Larger delta (>= 0.05) invalidates perimeter tree.
  visualiser.setVelocityBlend(0.26)
  expect(internals.isPerimeterTreeStale).toBe(true)
  visualiser.renderFrame(1 / 60)
  expect(internals.isPerimeterTreeStale).toBe(false)

  // Memoised RegularVelocityChunk.maxVelocity() returns the same tuple instance.
  const chunk = globalField(() => [3, 4], 30)
  expect(chunk.maxVelocity()).toBe(chunk.maxVelocity())
  expect(chunk.maxVelocity()).toEqual([3, 4])
  expect(gl.getError()).toBe(gl.NO_ERROR)
})
