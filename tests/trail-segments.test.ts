import { afterEach, describe, expect, onTestFinished, test, vi } from 'vite-plus/test'
import type { ProjectionShaderData } from '@/geographic/programs'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import type { ParticleBuffers } from '@/render/propagator'
import { StreamlineStyle } from '@/render'
import { TrailParticleShape } from '@/utils/particle-texture'
import type { StreamlineVisualiserOptions } from '@/visualiser'
import { createWebGl2Context, readTexture } from './utils'
import { createSpriteUrl, readBuffer } from './utils/particles'
import { createConstantVelocityImage, createVelocityImageFromFunction } from './utils/velocity'
import { createColormap, createVisualiser } from './utils/visualiser'

const SIZE = 256
const DT = 1 / 60
const STEP = 8 // Longest segment at DPR 1.
const EARTH_RADIUS = 6371008.8

afterEach(() => vi.unstubAllGlobals())

interface State {
  data: Float32Array
  segments: Float32Array
}

function readState(gl: WebGL2RenderingContext, buffers: ParticleBuffers, n: number): State {
  return {
    data: readBuffer(gl, buffers.data, 4 * n),
    segments: readBuffer(gl, buffers.segment, 4 * n)
  }
}

type Metric = (x0: number, y0: number, x1: number, y1: number) => number

/**
 * Checks every segment of a frame of one step: it is short, and it either
 * leaves from the particle's old position or is a dot at its new position.
 * Returns the number of particles that jumped to another place.
 */
function checkSegments(before: State | null, after: State, distance: Metric, maxLength = STEP): number {
  let jumps = 0
  let longest = 0
  let misplaced = 0
  for (let i = 0; i < after.data.length; i += 4) {
    const [x, y] = after.data.subarray(i, i + 2) as unknown as [number, number]
    const [x0, y0, x1, y1] = after.segments.subarray(i, i + 4) as unknown as [number, number, number, number]
    const length = distance(x0, y0, x1, y1)
    longest = Math.max(longest, length)
    const isDot = x0 === x1 && y0 === y1 && x0 === x && y0 === y
    if (before) {
      const [oldX, oldY] = before.data.subarray(i, i + 2) as unknown as [number, number]
      if (!isDot && distance(x0, y0, oldX, oldY) > 1e-2) misplaced++
      if (distance(oldX, oldY, x, y) > 1.5 * maxLength) jumps++
    } else if (!isDot) misplaced++
  }
  expect(misplaced).toBe(0)
  expect(longest).toBeLessThan(1.02 * maxLength)
  return jumps
}

/** Alpha of the trail texture, as rows from bottom to top. */
function trailAlpha(gl: WebGL2RenderingContext, texture: WebGLTexture, width = SIZE, height = SIZE) {
  const pixels = readTexture(gl, texture, width, height)
  return (x: number, y: number) => pixels[4 * (y * width + x) + 3]!
}

function columnPeaks(alpha: (x: number, y: number) => number, width = SIZE, height = SIZE): number[] {
  return Array.from({ length: width }, (_, x) => {
    let peak = 0
    for (let y = 0; y < height; y++) peak = Math.max(peak, alpha(x, y))
    return peak
  })
}

describe('planar', () => {
  const pixels: Metric = (x0, y0, x1, y1) => Math.hypot(x1 - x0, y1 - y0) * (SIZE / 2)
  // One clip unit is 128 pixels, so the fastest particles move 7 pixels.
  const speedFactor = 7 / (128 * DT)

  test('segments never connect a particle to its respawned position', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const gl = createWebGl2Context()
    let n = 2000
    const field = (angle: number) =>
      createVelocityImageFromFunction(32, 32, (x, y) =>
        x > 20 && y > 20 ? [Number.NaN, Number.NaN] : [Math.cos(angle), Math.sin(angle)]
      )
    const { visualiser, internals } = await createVisualiser(gl, {
      width: SIZE,
      height: SIZE,
      numParticles: n,
      velocityImage: field(0.3),
      options: { speedFactor, maxAge: 0.5, inflowSeeding: true, adaptiveDensity: true }
    })
    const update = vi.spyOn(internals.particlePropagator, 'update')
    visualiser.start()
    let before: State | null = null
    const run = (frames: number, dt = DT) => {
      let jumps = 0
      for (let i = 0; i < frames; i++) {
        update.mockClear()
        before = {
          data: readBuffer(gl, internals.particlePropagator.buffers.data, 4 * n),
          segments: new Float32Array()
        }
        visualiser.renderFrame(dt)
        expect(update).toHaveBeenCalledTimes(1)
        const after = readState(gl, internals.particlePropagator.buffers, n)
        jumps += checkSegments(before, after, pixels)
      }
      return jumps
    }
    // Ages out, leaves the domain and enters missing data, from the first frame.
    expect(run(20)).toBeGreaterThan(1000)
    visualiser.setVelocityImage(field(2), false)
    run(3)
    visualiser.setVelocityImage(field(4), true)
    run(3)
    n = 3000
    visualiser.setNumParticles(n)
    run(3)
    // Longer than 10% of the maximum age: resets the ages, then moves on.
    await visualiser.updateOptions({ maxDt: DT })
    const resetAges = vi.spyOn(internals.particlePropagator, 'resetAges')
    run(3, 1)
    expect(resetAges).toHaveBeenCalledTimes(3)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  })

  test('a particle recycled at the outflow draws its way out, not a streak back', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const gl = createWebGl2Context()
    const { visualiser, internals } = await createVisualiser(gl, {
      width: SIZE,
      height: SIZE,
      numParticles: 1,
      velocityImage: createConstantVelocityImage(4, 4, 1, 0),
      options: { speedFactor, maxAge: 100, inflowSeeding: true, particleSize: 6, fadeAmountPerSecond: 0 }
    })
    visualiser.start()
    // 1.28 pixels from the right edge.
    internals.particlePropagator.buffers.initialise(
      new Float32Array([0.99, 0, speedFactor, 0]),
      new Float32Array([1])
    )
    visualiser.renderFrame(DT)
    let peaks = columnPeaks(trailAlpha(gl, internals.trailTexture))
    expect(Math.min(...peaks.slice(-3))).toBeGreaterThan(64)
    expect(Math.max(...peaks.slice(0, -10))).toBe(0)
    // Next, it moves on from the inflow edge.
    visualiser.renderFrame(DT)
    peaks = columnPeaks(trailAlpha(gl, internals.trailTexture))
    expect(Math.max(...peaks.slice(0, 20))).toBeGreaterThan(64)
    expect(Math.max(...peaks.slice(20, -10))).toBe(0)
  })

  test('follows a tight vortex without spiralling outwards', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const gl = createWebGl2Context()
    const { visualiser, internals } = await createVisualiser(gl, {
      width: SIZE,
      height: SIZE,
      numParticles: 1,
      // Solid-body rotation; row 0 is north.
      velocityImage: createVelocityImageFromFunction(64, 64, (x, y) => [
        (y - 31.5) / 32,
        (x - 31.5) / 32
      ]),
      options: { speedFactor: 0.25 / DT, maxAge: 100, maxDisplacement: 100 }
    })
    visualiser.start()
    internals.particlePropagator.buffers.initialise(
      new Float32Array([0.25, 0, 0, 0.25 * (0.25 / DT)]),
      new Float32Array([1])
    )
    // Four turns, in steps of 0.25 radians: 8 pixels at a radius of 32. Euler
    // steps would increase the radius by a factor of 20.
    for (let i = 0; i < 100; i++) {
      visualiser.renderFrame(DT)
      const [x, y] = readBuffer(gl, internals.particlePropagator.buffers.data, 2) as unknown as [number, number]
      expect(Math.hypot(x, y) / 0.25).toBeGreaterThan(0.85)
      expect(Math.hypot(x, y) / 0.25).toBeLessThan(1.15)
    }
  })

  test('rotated rectangles sweep their width along the segment on any aspect ratio', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const gl = createWebGl2Context()
    const height = SIZE / 2
    // Moves to the upper right at 45 degrees on screen.
    const speed = 30 / (64 * DT)
    const { visualiser, internals } = await createVisualiser(gl, {
      width: SIZE,
      height,
      numParticles: 1,
      velocityImage: createConstantVelocityImage(4, 4, Math.SQRT1_2, Math.SQRT1_2),
      options: {
        speedFactor: speed,
        maxAge: 100,
        maxDisplacement: 100,
        particleSize: 32,
        growthRate: 1000,
        fadeAmountPerSecond: 0,
        trailParticleOptions: { shape: TrailParticleShape.Rectangle, aspectRatio: 4 }
      }
    })
    visualiser.start()
    const drawn = () => {
      const alpha = trailAlpha(gl, internals.trailTexture, SIZE, height)
      let along: [number, number] = [Infinity, -Infinity]
      let across: [number, number] = [Infinity, -Infinity]
      let area = 0
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < SIZE; x++) {
          if (alpha(x, y) < 128) continue
          area++
          const [a, c] = [(x + y) * Math.SQRT1_2, (x - y) * Math.SQRT1_2]
          along = [Math.min(along[0], a), Math.max(along[1], a)]
          across = [Math.min(across[0], c), Math.max(across[1], c)]
        }
      }
      return { area, along: along[1] - along[0], across: across[1] - across[0] }
    }
    internals.particlePropagator.buffers.initialise(
      new Float32Array([0, 0, 0.5 * speed * Math.SQRT1_2, speed * Math.SQRT1_2]),
      new Float32Array([1])
    )
    // At rest: 16 pixels across the flow and 4 along it.
    visualiser.renderFrame(0)
    const stamp = drawn()
    expect(Math.abs(stamp.across - 16)).toBeLessThan(2.5)
    expect(Math.abs(stamp.along - 4)).toBeLessThan(2.5)
    // Swept over 30 pixels.
    visualiser.renderFrame(DT)
    const swept = drawn()
    expect(Math.abs(swept.across - 16)).toBeLessThan(2.5)
    expect(Math.abs(swept.along - 34)).toBeLessThan(2.5)
    expect(Math.abs(swept.area - 16 * 34)).toBeLessThan(0.1 * 16 * 34)
  })

  test('overlapping segments keep the particle colour and the composite its background', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const canvas = new OffscreenCanvas(SIZE, SIZE)
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: false })!
    const { visualiser, internals } = await createVisualiser(gl, {
      width: SIZE,
      height: SIZE,
      numParticles: 1,
      velocityImage: createConstantVelocityImage(4, 4, 1, 0),
      options: {
        style: StreamlineStyle.ColoredParticles,
        particleColor: 'rgb(150, 60, 20)',
        particleSize: 16,
        speedFactor,
        maxAge: 100,
        growthRate: 1000,
        fadeAmountPerSecond: 0
      }
    })
    visualiser.start()
    internals.particlePropagator.buffers.initialise(
      new Float32Array([-0.5, 0, speedFactor, 0]),
      new Float32Array([1])
    )
    gl.clearColor(1, 1, 1, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    for (let i = 0; i < 6; i++) visualiser.renderFrame(DT)
    const pixels = new Uint8Array(4 * SIZE * SIZE)
    const read = () => gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    read()
    const at = (x: number, y: number) => [...pixels.subarray(4 * (y * SIZE + x), 4 * (y * SIZE + x) + 4)]
    // The trail runs from column 64 to 106. The colormap is white at speed 1.
    for (let x = 66; x < 104; x++) expect(at(x, SIZE / 2)).toEqual([150, 60, 20, 255])
    expect(at(200, SIZE / 2)).toEqual([255, 255, 255, 255])

    // Earlier colours do not mix with a new one.
    await visualiser.updateOptions({ particleColor: 'blue' })
    visualiser.renderFrame(DT)
    read()
    for (let x = 66; x < 104; x++) expect(at(x, SIZE / 2)).toEqual([0, 0, 255, 255])
  })

  test('draws sprites once per frame', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const gl = createWebGl2Context()
    const { visualiser } = await createVisualiser(gl, {
      width: SIZE,
      height: SIZE,
      velocityImage: createConstantVelocityImage(4, 4, 1, 0),
      options: { speedFactor: 3 * speedFactor, spriteUrl: await createSpriteUrl() }
    })
    visualiser.start()
    const draw = vi.spyOn(gl, 'drawArraysInstanced')
    visualiser.renderFrame(DT)
    expect(draw).toHaveBeenCalledTimes(3 + 1)
  })

  test('changing the trail particles switches between segments and stamps', async () => {
    vi.stubGlobal('devicePixelRatio', 1)
    const { visualiser, internals } = await createVisualiser(createWebGl2Context())
    const segments = internals.dtMin
    await visualiser.updateOptions({
      trailParticleOptions: { shape: TrailParticleShape.Rectangle, doRotate: false }
    })
    expect(internals.particleRenderer.doDrawSegments).toBe(false)
    expect(internals.dtMin).toBeCloseTo(segments / 8, 6)
    await visualiser.updateOptions({
      trailParticleOptions: { shape: TrailParticleShape.Rectangle }
    })
    expect(internals.particleRenderer.doDrawSegments).toBe(true)
    expect(internals.dtMin).toBeCloseTo(segments, 6)
    // Larger settings never shorten the steps, and only lengthen them above 8.
    await visualiser.updateOptions({ maxDisplacement: 3 })
    expect(internals.dtMin).toBeCloseTo(segments, 6)
    await visualiser.updateOptions({ maxDisplacement: 16 })
    expect(internals.dtMin).toBeCloseTo(2 * segments, 6)
  })
})

// Compiling the shaders takes most of the time, and is slow on a busy machine.
describe('geographic', { timeout: 30_000 }, () => {
  const mercator: ProjectionShaderData = {
    variantName: 'mercator',
    define: '#define PROJECTION_MERCATOR',
    vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) { return u_projection_matrix * vec4(p, 0.0, 1.0); }
vec4 projectTile(vec2 p, vec2 raw) { return projectTile(p); }`
  }
  // A perspective sphere with the camera at z = 3.
  const globe: ProjectionShaderData = {
    variantName: 'globe',
    define: '#define GLOBE',
    vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {
    float a = (p.x - 0.5) * 2.0 * PI;
    float b = atan(sinh((0.5 - p.y) * 2.0 * PI));
    vec3 n = vec3(sin(a) * cos(b), sin(b), cos(a) * cos(b));
    vec4 clip = u_projection_matrix * vec4(n, 1.0);
    // Like MapLibre, clip what is behind the horizon.
    clip.z = n.z < 1.0 / 3.0 ? 2.0 * clip.w : 0.0;
    return clip;
}
vec4 projectTile(vec2 p, vec2 raw) { return projectTile(p); }`
  }

  /** A view of the world from Mercator x = west to west + 1. */
  function mercatorView(west = 0): GeographicView {
    const matrix = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1 - 2 * west, 1, 0, 1]
    const size = 32
    const data = new Float32Array(4 * size * size)
    for (let i = 0; i < size * size; i++) {
      const lon = (west + ((i % size) + 0.5) / size - 0.5) * 2 * Math.PI
      const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (Math.floor(i / size) + 0.5)) / size)))
      data.set([Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat), 1], 4 * i)
    }
    return {
      shaderData: mercator,
      projectionData: {
        mainMatrix: matrix,
        fallbackMatrix: matrix,
        tileMercatorCoords: [0, 0, 1, 1],
        clippingPlane: [0, 0, 0, 0],
        projectionTransition: 0
      },
      metresPerPixel: (2 * Math.PI * EARTH_RADIUS) / SIZE,
      spawnTable: { width: size, height: size, data },
      worldCopies: [0, west === 0 ? 0 : 1],
      cameraChanged: false
    }
  }

  function globeView(): GeographicView {
    const scale = Math.sqrt(8)
    const view = mercatorView()
    return {
      ...view,
      shaderData: globe,
      projectionData: {
        ...view.projectionData,
        mainMatrix: [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 0, -1, 0, 0, 0, 3],
        clippingPlane: [0, 0, 1, -1 / 3],
        projectionTransition: 1
      },
      // At the centre, 1 radian is sqrt(8) / 2 clip units.
      metresPerPixel: EARTH_RADIUS / (Math.SQRT2 * (SIZE / 2))
    }
  }

  function field(
    f: (lon: number, lat: number) => [number, number],
    [west, south, east, north] = [-180, -90, 180, 90]
  ) {
    const [nx, ny] = [east! - west!, north! - south!]
    const u = new Float32Array(nx * ny)
    const v = new Float32Array(nx * ny)
    for (let i = 0; i < nx * ny; i++) {
      ;[u[i], v[i]] = f(west! + 0.5 + (i % nx), north! - 0.5 - Math.floor(i / nx))
    }
    return RegularVelocityChunk.fromComponents(
      { crs: 'EPSG:4326', nx, ny, x0: west! + 0.5, y0: north! - 0.5, dx: 1, dy: -1 },
      u,
      v
    )
  }

  /** `speed` is in pixels per frame, for a velocity of 1. */
  async function setup(
    n: number,
    speed: number,
    view: GeographicView,
    options: Partial<StreamlineVisualiserOptions> = {}
  ) {
    vi.stubGlobal('devicePixelRatio', 1)
    const canvas = new OffscreenCanvas(SIZE, SIZE)
    const gl = canvas.getContext('webgl2')!
    const visualiser = new GeographicStreamlineVisualiser(gl, SIZE, SIZE, n, {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 4,
      speedFactor: speed / ((SIZE / 2) * DT),
      speedExponent: 1,
      fadeAmountPerSecond: 0,
      maxDisplacement: 1,
      growthRate: 1000,
      maxAge: 100,
      ...options
    })
    onTestFinished(() => visualiser.destruct())
    await visualiser.initialise(createColormap())
    await visualiser.prepare(view.shaderData)
    const internals = visualiser as unknown as {
      outputBuffers: ParticleBuffers
      trailTexture: WebGLTexture
      propagate(...args: unknown[]): void
    }
    visualiser.setVelocityField(field(() => [1, 0]), true)
    visualiser.setView(view)
    visualiser.start()
    const place = (lon: number, lat = 0, pixels = speed) =>
      internals.outputBuffers.initialise(
        new Float32Array([lon, lat, pixels / ((SIZE / 2) * DT), 0]),
        new Float32Array([1])
      )
    return { gl, visualiser, internals, place }
  }

  test.each([
    ['Mercator', mercatorView, [-180, -90, 180, 90]],
    ['a region on Mercator', mercatorView, [-60, -40, 70, 50]],
    ['the globe', globeView, [-180, -90, 180, 90]]
  ] as const)('segments never connect a particle to its respawned position on %s', async (_, createView, bounds) => {
    const view = createView()
    let n = 2000
    const { gl, visualiser, internals } = await setup(n, 6, view, {
      maxAge: 0.5,
      inflowSeeding: true,
      viewportBuffer: true,
      horizonBuffer: true,
      adaptiveDensity: true
    })
    const swirl = (angle: number) =>
      field(
        (lon, lat) =>
          Math.sin(lon * 0.05) * Math.cos(lat * 0.07) > 0.8
            ? [Number.NaN, Number.NaN]
            : [Math.cos(angle), Math.sin(angle)],
        [...bounds]
      )
    // Metres, as lengths on the ground; longitudes wrap only between the old
    // position and the segment, never within a segment.
    const ground: Metric = (x0, y0, x1, y1) =>
      Math.hypot((x1 - x0) * Math.cos(0.5 * (y0 + y1)), y1 - y0) * (EARTH_RADIUS / view.metresPerPixel)
    const wrapped: Metric = (x0, y0, x1, y1) =>
      ground(x0 + 2 * Math.PI * Math.round((x1 - x0) / (2 * Math.PI)), y0, x1, y1)
    const propagate = vi.spyOn(internals, 'propagate')
    const run = (frames: number, dt = DT) => {
      let jumps = 0
      for (let i = 0; i < frames; i++) {
        propagate.mockClear()
        const before = {
          data: readBuffer(gl, internals.outputBuffers.data, 4 * n),
          segments: new Float32Array()
        }
        visualiser.setView(view)
        visualiser.renderFrame(dt)
        expect(propagate).toHaveBeenCalledTimes(1)
        const after = readState(gl, internals.outputBuffers, n)
        jumps += checkSegments(before, after, wrapped)
        for (let j = 0; j < 4 * n; j += 4) {
          expect(Math.abs(after.segments[j]! - after.segments[j + 2]!)).toBeLessThan(Math.PI)
        }
      }
      return jumps
    }
    visualiser.setVelocityField(swirl(0.3), true)
    expect(run(15)).toBeGreaterThan(500)
    visualiser.setVelocityField(swirl(2), false)
    run(2)
    visualiser.setVelocityField(swirl(4), true)
    run(2)
    n = 3000
    visualiser.setNumParticles(n)
    run(2)
    await visualiser.updateOptions({ maxDt: DT })
    run(2, 1)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  })

  test.each([
    ['Mercator', mercatorView, [6, 20, 60]],
    ['the globe', globeView, [6, 20]]
  ] as const)('trails have no gaps on %s', async (_, createView, speeds) => {
    const { gl, visualiser, internals, place } = await setup(1, speeds[0], createView())
    for (const speed of speeds) {
      await visualiser.updateOptions({ speedFactor: speed / ((SIZE / 2) * DT) })
      // Clears the trails.
      visualiser.setVelocityField(field(() => [1, 0]), true)
      place(-0.9, 0, speed)
      const frames = Math.ceil(100 / speed)
      for (let i = 0; i < frames; i++) visualiser.renderFrame(DT)
      const { data } = readState(gl, internals.outputBuffers, 1)
      const toColumn = (lon: number) => {
        if (createView === mercatorView) return (lon / (2 * Math.PI) + 0.5) * SIZE
        return (0.5 + (0.5 * Math.sqrt(8) * Math.sin(lon)) / (3 - Math.cos(lon))) * SIZE
      }
      const peaks = columnPeaks(trailAlpha(gl, internals.trailTexture))
      const drawn = peaks.slice(Math.ceil(toColumn(-0.9)), Math.floor(toColumn(data[0]!)))
      expect(drawn.length).toBeGreaterThan(50)
      expect(Math.min(...drawn)).toBeGreaterThan(64)
    }
  })

  test('segments cross the antimeridian in every world copy', async () => {
    // Lon 0 to 360, so the antimeridian is in the middle of the screen.
    const { gl, visualiser, internals, place } = await setup(1, 6, mercatorView(0.5))
    const longitude = (pixels: number) => Math.PI + (pixels / SIZE) * 2 * Math.PI
    place(longitude(-4))
    visualiser.renderFrame(DT)
    const { data, segments } = readState(gl, internals.outputBuffers, 1)
    expect(data[0]).toBeLessThan(-3)
    expect(segments[0]).toBeLessThan(-Math.PI)
    let peaks = columnPeaks(trailAlpha(gl, internals.trailTexture))
    expect(Math.min(...peaks.slice(SIZE / 2 - 4, SIZE / 2 + 2))).toBeGreaterThan(64)
    expect(Math.max(...peaks.slice(0, SIZE / 2 - 8), ...peaks.slice(SIZE / 2 + 6))).toBe(0)

    // Lon -180 to 180: no streak across the map.
    const world = await setup(1, 6, mercatorView())
    world.place(longitude(-4))
    world.visualiser.renderFrame(DT)
    peaks = columnPeaks(trailAlpha(world.gl, world.internals.trailTexture))
    expect(Math.max(...peaks.slice(0, 3))).toBeGreaterThan(64)
    expect(Math.max(...peaks.slice(8, -8))).toBe(0)
  })

  test('draws sprites once per frame in every world copy', async () => {
    const { gl, visualiser } = await setup(16, 20, mercatorView(0.5), {
      spriteUrl: await createSpriteUrl()
    })
    const draw = vi.spyOn(gl, 'drawArraysInstanced')
    visualiser.renderFrame(DT)
    expect(draw).toHaveBeenCalledTimes(2 * (3 + 1))
  })
})
