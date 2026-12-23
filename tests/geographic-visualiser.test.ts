import { expectPendingDensityCleanup, trackResources } from './utils/resources'
import { createParticleData, createSpriteUrl } from './utils/particles'
import { expect, test, vi } from 'vite-plus/test'
import type { CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl'
import {
  CurvilinearGrid,
  CurvilinearVelocityField
} from '@/geographic/curvilinear-velocity-field'
import {
  NORTH_POLE_Y,
  SOUTH_POLE_Y,
  mercatorBoundsOf,
  createDomainMeshData
} from '@/geographic/domain-mesh'
import {
  GeographicStreamlineLayer,
  buildSpawnTable,
  countCopiesOnScreen,
  visibleWorldCopies
} from '@/geographic/layer'
import type {
  GeographicPrograms,
  ProjectionShaderData,
  ProjectionUniformData
} from '@/geographic/programs'
import {
  MISSING_FLOAT_SENTINEL,
  RegularVelocityChunk,
  type RegularGrid,
  type VelocityTextureField
} from '@/geographic/regular-velocity-chunk'
import {
  GeographicStreamlineVisualiser,
  type GeographicView,
  type SpawnTable
} from '@/geographic/visualiser'
import {
  NestedVelocityField,
  type VelocityField
} from '@/geographic/velocity-field'
import { StreamlineStyle } from '@/render'
import type { ParticleRenderer } from '@/render/particles'
import type { ParticleBuffers } from '@/render/propagator'
import { Colormap } from '@/utils/colormap'
import { TrailParticleShape } from '@/utils/particle-texture'
import {
  StreamlineVisualiser,
  type StreamlineVisualiserOptions
} from '@/visualiser'
import { assertMagnitudeColoredParticleBlending } from './utils'
import { globalField, worldSpawnTable } from './utils/geographic'

const EARTH_RADIUS = 6371008.8
const WIDTH = 256
const HEIGHT = 256

// MapLibre's Mercator prelude, as `CustomRenderMethodInput.shaderData` gives it.
const mercatorShaderData: ProjectionShaderData = {
  variantName: 'mercator',
  vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
  define: '#define PROJECTION_MERCATOR'
}

// The whole Mercator world fills the viewport: x 0..1 → clip -1..1, and y 0..1
// (north to south) → clip 1..-1. Column-major.
const worldMatrix = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1, 1, 0, 1]
const worldProjection: ProjectionUniformData = {
  mainMatrix: worldMatrix,
  fallbackMatrix: worldMatrix,
  tileMercatorCoords: [0, 0, 1, 1],
  clippingPlane: [0, 0, 0, 0],
  projectionTransition: 0
}

interface VisualiserInternals {
  outputBuffers: ParticleBuffers
  trail: { width: number; height: number }
  trailTexture: WebGLTexture
  velocityTexture: WebGLTexture | null
  meshVertexArray: WebGLVertexArrayObject | null
  fadeRenderer: { framebuffer: WebGLFramebuffer } | null
  magnitudeTexture: WebGLTexture | null
  magnitudeFramebuffer: WebGLFramebuffer | null
  fullscreenVertexArray: WebGLVertexArrayObject | null
  compositeCachedProgram: { program: WebGLProgram } | null
  isMagnitudeCacheValid: boolean
  dtMin: number
  programs: { get(data: ProjectionShaderData): GeographicPrograms | null }
  propagate(programs: GeographicPrograms, dt: number): void
  drawParticles(programs: GeographicPrograms, isSprite: boolean): void
  drawComposite(programs: GeographicPrograms): void
}

interface ScreenVisualiserInternals {
  particlePropagator: { buffers: ParticleBuffers }
  particleRenderer: ParticleRenderer
  spriteRenderer: ParticleRenderer
}

function createContext(antialias = true): WebGL2RenderingContext {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT)
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias })
  if (!gl) throw new Error('Failed to create WebGL2 context.')
  return gl
}

function createOptions(
  overrides: Partial<StreamlineVisualiserOptions> = {}
): StreamlineVisualiserOptions {
  return {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 3,
    maxDisplacement: 1,
    maxAge: 2,
    speedExponent: 1,
    ...overrides
  }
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

function worldView(
  metresPerPixel: number,
  cameraChanged = false
): GeographicView {
  return {
    shaderData: mercatorShaderData,
    projectionData: worldProjection,
    metresPerPixel,
    spawnTable: worldSpawnTable(),
    worldCopies: [0, 0],
    cameraChanged
  }
}

async function createVisualiser(
  gl: WebGL2RenderingContext,
  numParticles: number,
  options: StreamlineVisualiserOptions,
  colormap: Colormap
): Promise<GeographicStreamlineVisualiser> {
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    WIDTH,
    HEIGHT,
    numParticles,
    options
  )
  await visualiser.initialise(colormap)
  await visualiser.prepare(mercatorShaderData)
  return visualiser
}

function readParticles(
  gl: WebGL2RenderingContext,
  visualiser: GeographicStreamlineVisualiser,
  numParticles: number
): { data: Float32Array; ages: Float32Array } {
  const buffers = (visualiser as unknown as VisualiserInternals).outputBuffers
  const data = new Float32Array(4 * numParticles)
  const ages = new Float32Array(numParticles)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)
  gl.bindBuffer(gl.ARRAY_BUFFER, buffers.age)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)
  gl.bindBuffer(gl.ARRAY_BUFFER, null)
  return { data, ages }
}

function writeParticles(
  visualiser: GeographicStreamlineVisualiser,
  data: Float32Array,
  ages: Float32Array
): void {
  const buffers = (visualiser as unknown as VisualiserInternals).outputBuffers
  buffers.initialise(data, ages)
}

/**
 * Runs propagation steps directly, so that particles are neither drawn nor
 * resampled from the spawn table.
 */
function propagate(
  visualiser: GeographicStreamlineVisualiser,
  dt: number,
  numSteps: number
): void {
  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)
  if (!programs) throw new Error('Programs are not ready.')
  for (let i = 0; i < numSteps; i++) internals.propagate(programs, dt)
}

// With speedExponent 1, a speed s moves s · speedFactor clip units per second,
// and one clip unit is HEIGHT / 2 pixels. This scale makes that s m/s.
const physicalMetresPerPixel = (speedFactor: number) =>
  2 / (HEIGHT * speedFactor)

function wrapAngle(angle: number): number {
  return angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI))
}

test('advects solid-body rotation exactly along latitude circles', async () => {
  const gl = createContext()
  const speed = 100 // m/s at the equator
  const options = createOptions({ maxAge: 1e9, speedFactor: 0.1 })
  // Never let the visibility test reject a particle.
  const field = globalField(
    (_, lat) => [speed * Math.cos((lat * Math.PI) / 180), 0],
    0.25
  )
  const colormap = createColormap()
  const latitudes = [0, 0.5, -1.0, 1.3, -1.4]
  const visualiser = await createVisualiser(
    gl,
    latitudes.length,
    options,
    colormap
  )
  visualiser.setVelocityField(field, true)
  visualiser.setView(worldView(physicalMetresPerPixel(options.speedFactor)))

  const startLongitude = 2.5 // radians, so particles cross the antimeridian
  const data = new Float32Array(4 * latitudes.length)
  latitudes.forEach((lat, i) => {
    const clipSpeed = speed * Math.cos(lat) * options.speedFactor
    data.set([startLongitude, lat, clipSpeed, 0], 4 * i)
  })
  writeParticles(visualiser, data, new Float32Array(latitudes.length))

  // 1000 steps of 60 s: 1.5 rad of longitude at the equator, more than the
  // displacement of a particle's lifetime on screen.
  const dt = 60
  const numSteps = 1000
  propagate(visualiser, dt, numSteps)
  const { data: result } = readParticles(gl, visualiser, latitudes.length)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  // Solid-body rotation: every latitude turns by the same angle.
  const expectedAngle = (speed * dt * numSteps) / EARTH_RADIUS
  latitudes.forEach((lat, i) => {
    const lon = result[4 * i] as number
    const newLat = result[4 * i + 1] as number
    expect(Math.abs(newLat - lat), `latitude of particle ${i}`).toBeLessThan(
      1e-5
    )
    const turned = wrapAngle(lon - startLongitude)
    expect(
      Math.abs(turned - wrapAngle(expectedAngle)) / expectedAngle,
      `longitude of particle ${i}`
    ).toBeLessThan(1e-3)
  })
  visualiser.destruct()
})

test('crosses the antimeridian and high latitudes without drifting', async () => {
  const gl = createContext()
  const speed = 100
  const options = createOptions({ maxAge: 1e9, speedFactor: 0.1 })
  // Rotation about an axis at 180° E, 30° N, so paths cross the antimeridian
  // and reach high latitudes. Particles stay within Mercator's latitudes, so
  // they never reach the poles.
  const tilt = (60 * Math.PI) / 180
  const axis = [-Math.sin(tilt), 0, Math.cos(tilt)] as const
  const velocityAt = (lonRad: number, latRad: number): [number, number] => {
    const x = [
      Math.cos(latRad) * Math.cos(lonRad),
      Math.cos(latRad) * Math.sin(lonRad),
      Math.sin(latRad)
    ]
    const v = [
      speed * (axis[1] * x[2]! - axis[2] * x[1]!),
      speed * (axis[2] * x[0]! - axis[0] * x[2]!),
      speed * (axis[0] * x[1]! - axis[1] * x[0]!)
    ]
    const east = [-Math.sin(lonRad), Math.cos(lonRad), 0]
    const north = [
      -Math.sin(latRad) * Math.cos(lonRad),
      -Math.sin(latRad) * Math.sin(lonRad),
      Math.cos(latRad)
    ]
    const dot = (a: number[], b: number[]) =>
      a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
    return [dot(v, east), dot(v, north)]
  }
  const field = globalField(
    (lon, lat) => velocityAt((lon * Math.PI) / 180, (lat * Math.PI) / 180),
    0.25
  )
  // Start points at 50° and 40° from the axis; the first circle reaches 80° N.
  const starts: [number, number][] = [
    [Math.PI, (-20 * Math.PI) / 180],
    [Math.PI, (-10 * Math.PI) / 180]
  ]
  const visualiser = await createVisualiser(
    gl,
    starts.length,
    options,
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  visualiser.setView(worldView(physicalMetresPerPixel(options.speedFactor)))

  const data = new Float32Array(4 * starts.length)
  starts.forEach(([lon, lat], i) => {
    const [ve, vn] = velocityAt(lon, lat)
    data.set(
      [lon, lat, ve * options.speedFactor, vn * options.speedFactor],
      4 * i
    )
  })
  writeParticles(visualiser, data, new Float32Array(starts.length))

  const toUnit = ([lon, lat]: [number, number]) => [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat)
  ]
  const dotAxis = (x: number[]) =>
    x[0]! * axis[0] + x[1]! * axis[1] + x[2]! * axis[2]

  // Follow the particles in chunks and check that they stay on their circles
  // around the axis, and turn at the right rate.
  const dt = 60
  const stepsPerCheck = 500
  const numChecks = 6
  const expectedAngle = (speed * dt * stepsPerCheck * numChecks) / EARTH_RADIUS
  let maxDrift = 0
  let crossedAntimeridian = false
  const previous = starts.map(([lon]) => lon)
  for (let check = 0; check < numChecks; check++) {
    propagate(visualiser, dt, stepsPerCheck)
    const { data: result } = readParticles(gl, visualiser, starts.length)
    starts.forEach((start, i) => {
      const position: [number, number] = [result[4 * i]!, result[4 * i + 1]!]
      maxDrift = Math.max(
        maxDrift,
        Math.abs(dotAxis(toUnit(position)) - dotAxis(toUnit(start)))
      )
      if (Math.abs(position[0] - previous[i]!) > Math.PI)
        crossedAntimeridian = true
      previous[i] = position[0]
    })
  }
  expect(crossedAntimeridian).toBe(true)
  // After 2.8 rad (about 18 000 km, far beyond a particle's lifetime) the
  // particles are within 1e-4 (about 600 m) of their circles: float32
  // rounding and the bilinear interpolation of the 0.25° field.
  expect(maxDrift).toBeLessThan(1e-4)

  // Total angle turned about the axis.
  const { data: result } = readParticles(gl, visualiser, starts.length)
  starts.forEach((start, i) => {
    const project = (x: number[]) => {
      const d = dotAxis(x)
      return [x[0]! - d * axis[0], x[1]! - d * axis[1], x[2]! - d * axis[2]]
    }
    const a = project(toUnit(start))
    const b = project(toUnit([result[4 * i]!, result[4 * i + 1]!]))
    const cross = [
      a[1]! * b[2]! - a[2]! * b[1]!,
      a[2]! * b[0]! - a[0]! * b[2]!,
      a[0]! * b[1]! - a[1]! * b[0]!
    ]
    const sin = cross[0]! * axis[0] + cross[1]! * axis[1] + cross[2]! * axis[2]
    const cos = a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!
    const turned = Math.atan2(sin, cos)
    expect(
      Math.abs(turned - wrapAngle(expectedAngle)) / expectedAngle
    ).toBeLessThan(1e-3)
  })
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('spawns particles on screen and moves them at the screen speed of screen mode', async () => {
  const gl = createContext()
  const numParticles = 2000
  const options = createOptions({ maxAge: 5, speedFactor: 0.1 })
  // Uniform 10 m/s eastward wind.
  const field = globalField(() => [10, 0])
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    options,
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  const metresPerPixel = 5000
  visualiser.setView(worldView(metresPerPixel))
  visualiser.start()

  // The first frame spawns everything.
  visualiser.renderFrame(1 / 60)
  const before = readParticles(gl, visualiser, numParticles)
  const live = Array.from({ length: numParticles }, (_, i) => i).filter(
    i => before.data[4 * i + 2] !== 0
  )
  expect(live.length).toBeGreaterThan(0.95 * numParticles)

  // Every particle is in Mercator's latitudes and has an eastward velocity.
  for (const i of live) {
    expect(Math.abs(before.data[4 * i + 1]!)).toBeLessThanOrEqual(1.4844223)
    expect(before.data[4 * i + 2]).toBeCloseTo(10 * options.speedFactor, 4)
    expect(Math.abs(before.data[4 * i + 3]!)).toBeLessThan(1e-4)
  }

  // Screen mode moves 10 m/s × speedFactor = 1 clip unit per second, i.e.
  // HEIGHT / 2 pixels per second. Here that is HEIGHT / 2 × metresPerPixel
  // metres per second along the ground.
  const dt = 1 / 30
  visualiser.renderFrame(dt)
  const after = readParticles(gl, visualiser, numParticles)
  const expectedMetres =
    ((10 * options.speedFactor * HEIGHT) / 2) * metresPerPixel * dt
  let numChecked = 0
  for (const i of live) {
    // Skip particles that were respawned in between.
    if (Math.abs(after.ages[i]! - before.ages[i]! - dt) > 1e-6) continue
    const lat = before.data[4 * i + 1]!
    const dLon = wrapAngle(after.data[4 * i]! - before.data[4 * i]!)
    const metres = dLon * EARTH_RADIUS * Math.cos(lat)
    expect(Math.abs(metres - expectedMetres) / expectedMetres).toBeLessThan(
      0.01
    )
    numChecked++
  }
  expect(numChecked).toBeGreaterThan(0.9 * live.length)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

async function createFrameTimingVisualiser(
  gl: WebGL2RenderingContext,
  numParticles: number,
  options: Partial<StreamlineVisualiserOptions>
) {
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions(options),
    createColormap()
  )
  visualiser.setVelocityField(
    globalField(() => [10, 0], 10),
    true
  )
  visualiser.setView(worldView(5000))
  visualiser.start()
  return visualiser
}

test('clamps large tab-resume dt to default maxDt while still resetting ages from raw dt', async () => {
  const gl = createContext()
  const numParticles = 200
  const metresPerPixel = 5000
  const options = {
    maxAge: 10,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 0.32,
    adaptiveDensity: true
  }
  const visualiser = await createFrameTimingVisualiser(
    gl,
    numParticles,
    options
  )

  // First frame spawns particles.
  visualiser.renderFrame(1 / 60)
  const before = readParticles(gl, visualiser, numParticles)
  const live = Array.from({ length: numParticles }, (_, i) => i).filter(
    i => before.data[4 * i + 2] !== 0
  )
  expect(live.length).toBeGreaterThan(0.95 * numParticles)

  const internals = visualiser as unknown as VisualiserInternals & {
    resetAges(): void
    fadeRenderer: {
      framebuffer: WebGLFramebuffer
      render(fadeAmount: number): void
    }
    density: { update(...args: unknown[]): boolean }
  }
  expect(internals.dtMin).toBeCloseTo(0.02, 6)

  const resetAgesSpy = vi.spyOn(internals, 'resetAges')
  const propagateSpy = vi.spyOn(internals, 'propagate')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')
  const densitySpy = vi.spyOn(internals.density, 'update')

  // Tab resume with raw dt = 5.0 s (> 0.1 * maxAge = 1.0 s), default maxDt = 0.1 s.
  visualiser.renderFrame(5.0)

  expect(resetAgesSpy).toHaveBeenCalledTimes(1)
  expect(propagateSpy).toHaveBeenCalledTimes(5)
  const totalDt = propagateSpy.mock.calls.reduce(
    (sum, [, dtSub]) => sum + dtSub,
    0
  )
  expect(totalDt).toBeCloseTo(0.1, 6)
  expect(fadeSpy).toHaveBeenCalledTimes(1)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.1, 6)
  expect(densitySpy).toHaveBeenCalledTimes(1)
  expect(densitySpy.mock.calls[0]![0]).toBeCloseTo(0.1, 6)

  // Verify displacement corresponds to clamped 0.1 s, not raw 5.0 s.
  const after = readParticles(gl, visualiser, numParticles)
  const expectedMetres =
    ((10 * options.speedFactor * HEIGHT) / 2) * metresPerPixel * 0.1
  let movedByClampedDt = 0
  for (const i of live) {
    const lat = before.data[4 * i + 1]!
    if (Math.abs(after.data[4 * i + 1]! - lat) > 1e-4) continue
    const dLon = wrapAngle(after.data[4 * i]! - before.data[4 * i]!)
    const metres = dLon * EARTH_RADIUS * Math.cos(lat)
    if (Math.abs(metres - expectedMetres) / expectedMetres < 0.02) {
      movedByClampedDt++
    }
  }
  expect(movedByClampedDt).toBeGreaterThan(0.9 * live.length)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('respects custom maxDt and Infinity maxDt in GeographicStreamlineVisualiser', async () => {
  const gl = createContext()
  const visualiser = await createFrameTimingVisualiser(gl, 64, {
    maxAge: 10,
    maxDisplacement: 0.32,
    fadeAmountPerSecond: 1,
    maxDt: 0.04
  })

  const internals = visualiser as unknown as VisualiserInternals & {
    fadeRenderer: { render(fadeAmount: number): void }
  }
  const propagateSpy = vi.spyOn(internals, 'propagate')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')

  visualiser.renderFrame(5.0)
  expect(propagateSpy).toHaveBeenCalledTimes(2)
  expect(
    propagateSpy.mock.calls.reduce((sum, [, dtSub]) => sum + dtSub, 0)
  ).toBeCloseTo(0.04, 6)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.04, 6)

  await visualiser.updateOptions({ maxDt: Infinity })
  propagateSpy.mockClear()
  fadeSpy.mockClear()

  const dtLocation = internals.programs.get(mercatorShaderData)!.propagate.getUniformLocation('u_dt')
  const uniforms = vi.spyOn(gl, 'uniform1f')
  const attributes = vi.spyOn(gl, 'vertexAttribPointer')
  visualiser.renderFrame(0.5)
  expect(propagateSpy).toHaveBeenCalledTimes(25)
  expect(uniforms.mock.calls.filter(([location]) => location === dtLocation)).toHaveLength(1)
  expect(attributes).not.toHaveBeenCalled()
  expect(
    propagateSpy.mock.calls.reduce((sum, [, dtSub]) => sum + dtSub, 0)
  ).toBeCloseTo(0.5, 6)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.5, 6)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('handles zero, negative, and non-finite dt safely in GeographicStreamlineVisualiser', async () => {
  const gl = createContext()
  const numParticles = 128
  const visualiser = await createFrameTimingVisualiser(gl, numParticles, {
    maxAge: 5,
    fadeAmountPerSecond: 1
  })

  // Keep the timing assertion independent of random edge or age respawns.
  writeParticles(
    visualiser,
    createParticleData(numParticles, i => [i / numParticles - 0.5, 0, 10, 0]),
    new Float32Array(numParticles).fill(1)
  )
  visualiser.renderFrame(1 / 60)
  const before = readParticles(gl, visualiser, numParticles)
  const live = Array.from({ length: numParticles }, (_, i) => i).filter(
    i => before.data[4 * i + 2] !== 0
  )
  expect(live.length).toBeGreaterThan(0.95 * numParticles)

  const internals = visualiser as unknown as VisualiserInternals & {
    resetAges(): void
    fadeRenderer: { render(fadeAmount: number): void }
  }
  const resetAgesSpy = vi.spyOn(internals, 'resetAges')
  const propagateSpy = vi.spyOn(internals, 'propagate')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')

  for (const invalidDt of [0, -0.5, Number.NaN, Infinity, -Infinity]) {
    propagateSpy.mockClear()
    fadeSpy.mockClear()
    visualiser.renderFrame(invalidDt)
    expect(resetAgesSpy).not.toHaveBeenCalled()
    expect(fadeSpy).toHaveBeenCalledWith(0)
    expect(propagateSpy).toHaveBeenCalledTimes(1)
    expect(propagateSpy.mock.calls[0]![1]).toBe(0)
  }

  const after = readParticles(gl, visualiser, numParticles)
  for (let i = 0; i < after.data.length; i++) {
    expect(Number.isFinite(after.data[i])).toBe(true)
  }
  for (let i = 0; i < after.ages.length; i++) {
    expect(Number.isFinite(after.ages[i])).toBe(true)
  }
  for (const i of live) {
    expect(after.data[4 * i]).toBeCloseTo(before.data[4 * i]!, 5)
    expect(after.data[4 * i + 1]).toBeCloseTo(before.data[4 * i + 1]!, 5)
    expect(after.ages[i]).toBeCloseTo(before.ages[i]!, 5)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('keeps particles out of areas without data and draws the composite there', async () => {
  const gl = createContext()
  const numParticles = 2000
  // Data only in the eastern hemisphere.
  const field = globalField(lon => (lon > 0 ? [5, 5] : [NaN, NaN]))
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions(),
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  // Spawn table masks the western half out explicitly (e.g. off-globe cells).
  const table = worldSpawnTable()
  for (let row = 0; row < table.height; row++) {
    for (let column = 0; column < table.width / 2; column++) {
      table.data[4 * (row * table.width + column) + 3] = 0
    }
  }
  visualiser.setView({ ...worldView(5000), spawnTable: table })
  visualiser.start()

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  for (let frame = 0; frame < 10; frame++) visualiser.renderFrame(1 / 60)

  const { data } = readParticles(gl, visualiser, numParticles)
  for (let i = 0; i < numParticles; i++) {
    if (data[4 * i + 2] === 0 && data[4 * i + 3] === 0) continue
    // Live particles are in the eastern hemisphere (allowing for the edge
    // cell, interpolated to just across 0°).
    expect(data[4 * i]!).toBeGreaterThan(-0.02)
  }

  // The composite covers the eastern half of the canvas only.
  const pixels = new Uint8Array(4 * WIDTH * HEIGHT)
  gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  const alphaAt = (x: number, y: number) => pixels[4 * (y * WIDTH + x) + 3]!
  expect(alphaAt(WIDTH / 4, HEIGHT / 2)).toBe(0)
  expect(alphaAt((3 * WIDTH) / 4, HEIGHT / 2)).toBeGreaterThan(0)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('respawns particles that leave the screen', async () => {
  const gl = createContext()
  const numParticles = 500
  const options = createOptions({ maxAge: 1e9 })
  const field = globalField(() => [10, 0])
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    options,
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  // Only the middle of the world is on screen: x 0.25..0.75 fills clip space.
  const zoomed = [4, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -2, 1, 0, 1]
  visualiser.setView({
    ...worldView(5000),
    projectionData: {
      ...worldProjection,
      mainMatrix: zoomed,
      fallbackMatrix: zoomed
    },
    spawnTable: worldSpawnTable(16, 0.25, 0.75)
  })
  // A particle far east, off screen, and one on screen.
  writeParticles(
    visualiser,
    new Float32Array([2.5, 0, 1, 0, 0, 0, 1, 0]),
    new Float32Array([1, 1])
  )
  propagate(visualiser, 1 / 60, 1)
  const { data, ages } = readParticles(gl, visualiser, 2)
  // Off screen: respawned somewhere on screen (|lon| < π/2), with age 0.
  expect(ages[0]).toBe(0)
  expect(Math.abs(data[0]!)).toBeLessThan(Math.PI / 2)
  // On screen: moved on.
  expect(ages[1]).toBeCloseTo(1 + 1 / 60, 5)
  visualiser.destruct()
})

/** Width and height in pixels of what was drawn to the default framebuffer. */
function drawnSize(gl: WebGL2RenderingContext): [number, number] {
  const pixels = new Uint8Array(4 * WIDTH * HEIGHT)
  gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  let [xMin, xMax, yMin, yMax] = [WIDTH, -1, HEIGHT, -1]
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      if (pixels[4 * (y * WIDTH + x) + 3]! < 128) continue
      xMin = Math.min(xMin, x)
      xMax = Math.max(xMax, x)
      yMin = Math.min(yMin, y)
      yMax = Math.max(yMax, y)
    }
  }
  return [xMax - xMin + 1, yMax - yMin + 1]
}

test.each([
  { pass: 'trail particles', isSprite: false },
  { pass: 'sprites', isSprite: true }
])('draws $pass at the same size as screen mode', async ({ isSprite }) => {
  const particleSize = 32
  const options = createOptions({
    particleSize,
    growthRate: 100,
    trailParticleOptions: {
      shape: TrailParticleShape.Rectangle,
      doRotate: false
    },
    spriteUrl: isSprite ? await createSpriteUrl() : undefined
  })
  const ages = new Float32Array([1])

  // One particle in the middle of the screen, at its full size.
  const screenGl = createContext()
  const screen = new StreamlineVisualiser(screenGl, WIDTH, HEIGHT, 1, options)
  await screen.initialise(createColormap())
  const screenInternals = screen as unknown as ScreenVisualiserInternals
  const buffers = screenInternals.particlePropagator.buffers
  buffers.initialise(new Float32Array([0, 0, 1, 0]), ages)
  const renderer = isSprite
    ? screenInternals.spriteRenderer
    : screenInternals.particleRenderer
  screenGl.bindFramebuffer(screenGl.FRAMEBUFFER, null)
  screenGl.viewport(0, 0, WIDTH, HEIGHT)
  renderer.render(buffers, { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 })
  const screenSize = drawnSize(screenGl)
  screen.destruct()

  // The same particle at 0° E, 0° N, which this view puts in the middle too.
  const geoGl = createContext()
  const geographic = await createVisualiser(geoGl, 1, options, createColormap())
  geographic.setView(worldView(5000))
  writeParticles(geographic, new Float32Array([0, 0, 1, 0]), ages)
  const geoInternals = geographic as unknown as VisualiserInternals
  const programs = geoInternals.programs.get(mercatorShaderData)
  if (!programs) throw new Error('Programs are not ready.')
  geoGl.bindFramebuffer(geoGl.FRAMEBUFFER, null)
  geoGl.viewport(0, 0, WIDTH, HEIGHT)
  const draw = vi.spyOn(geoGl, 'drawArraysInstanced')
  geoInternals.drawParticles(programs, isSprite)
  expect(draw).toHaveBeenCalledWith(geoGl.TRIANGLE_STRIP, 0, 4, 1)
  const geoSize = drawnSize(geoGl)
  expect(geoGl.getError()).toBe(geoGl.NO_ERROR)
  geographic.destruct()

  const expectedSize = (particleSize * devicePixelRatio) / 2
  expect(Math.abs(screenSize[0] - expectedSize)).toBeLessThanOrEqual(1)
  expect(Math.abs(screenSize[1] - expectedSize)).toBeLessThanOrEqual(1)
  expect(Math.abs(geoSize[0] - screenSize[0])).toBeLessThanOrEqual(1)
  expect(Math.abs(geoSize[1] - screenSize[1])).toBeLessThanOrEqual(1)
})

test('finds the visible world copies from the Mercator matrix', () => {
  expect(visibleWorldCopies(worldMatrix)).toEqual([0, 0])
  // Zoomed out: x -1..2 fills clip space.
  const wide = [2 / 3, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1 / 3, 1, 0, 1]
  expect(visibleWorldCopies(wide)).toEqual([-1, 1])
  // Panned east by half a world: x 0.5..1.5.
  const panned = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -2, 1, 0, 1]
  expect(visibleWorldCopies(panned)).toEqual([0, 1])

  // Three whole worlds: every location shows three times.
  expect(countCopiesOnScreen(wide, 170, 0, [-1, 1])).toBe(3)
  // x 0.25..1.75: 0° E (x 0.5) shows twice, 170° E (x 0.97) once.
  const oneAndAHalf = [4 / 3, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -4 / 3, 1, 0, 1]
  expect(visibleWorldCopies(oneAndAHalf)).toEqual([0, 1])
  expect(countCopiesOnScreen(oneAndAHalf, 0, 0, [0, 1])).toBe(2)
  expect(countCopiesOnScreen(oneAndAHalf, 170, 0, [0, 1])).toBe(1)
  expect(countCopiesOnScreen(worldMatrix, 0, 0, [0, 0])).toBe(1)
})

test('spawns evenly over the screen, also near its edges', async () => {
  const gl = createContext()
  const numParticles = 20000
  const field = globalField(() => [1, 0])
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions({ maxAge: 1e9 }),
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  visualiser.setView(worldView(1))
  visualiser.start()
  // One step spawns all particles.
  propagate(visualiser, 1e-6, 1)
  const { data } = readParticles(gl, visualiser, numParticles)

  // Histogram of screen x (Mercator x for this view) in 32 bins.
  const bins = new Array(32).fill(0)
  for (let i = 0; i < numParticles; i++) {
    const x = data[4 * i]! / (2 * Math.PI) + 0.5
    bins[Math.min(Math.floor(x * 32), 31)]++
  }
  const expected = numParticles / 32
  for (const count of bins) {
    // Clamping at the edges used to pile particles onto the outer cell
    // centres and leave the outer half-cells empty.
    expect(Math.abs(count - expected) / expected).toBeLessThan(0.2)
  }
  visualiser.destruct()
})

test('builds the domain mesh over the outer cell edges', () => {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 281,
    ny: 169,
    x0: -25,
    y0: 72,
    dx: 0.25,
    dy: -0.25
  }
  const chunk = RegularVelocityChunk.fromComponents(
    grid,
    new Float32Array(281 * 169),
    new Float32Array(281 * 169)
  )
  const bounds = mercatorBoundsOf(chunk)
  expect(bounds.west).toBeCloseTo(-25.125 / 360 + 0.5, 10)
  expect(bounds.east).toBeCloseTo(45.125 / 360 + 0.5, 10)
  expect(bounds.north).toBeLessThan(bounds.south)

  const { vertices, indices } = createDomainMeshData(bounds)
  // About one quad per 2°: 70.25° → 36 quads, 42.25° → 22 quads.
  expect(vertices).toHaveLength(2 * 37 * 23)
  expect(indices).toHaveLength(6 * 36 * 22)
  expect(Math.max(...indices)).toBe(37 * 23 - 1)
  expect(vertices[0]).toBeCloseTo(bounds.west, 6)
  expect(vertices[1]).toBeCloseTo(bounds.north, 6)
  expect(vertices[vertices.length - 2]).toBeCloseTo(bounds.east, 6)
  expect(vertices[vertices.length - 1]).toBeCloseTo(bounds.south, 6)

  // A global grid wraps: the mesh spans the whole world, and is extended to
  // both poles.
  const global = globalField(() => [0, 0])
  const globalBounds = mercatorBoundsOf(global)
  expect(globalBounds.east - globalBounds.west).toBeCloseTo(1, 10)
  const globalMesh = createDomainMeshData(globalBounds)
  const ys = globalMesh.vertices.filter((_, i) => i % 2 === 1)
  expect(ys[0]).toBe(NORTH_POLE_Y)
  expect(ys[ys.length - 1]).toBe(SOUTH_POLE_Y)
  // The regional grid above does not reach the poles.
  expect(Math.min(...vertices.filter((_, i) => i % 2 === 1))).toBeGreaterThan(0)
})

/** Creates a caller-owned RG32F or RG16F velocity texture for a regular grid. */
function createFloatVelocityTexture(
  gl: WebGL2RenderingContext,
  grid: RegularGrid,
  f: (lon: number, lat: number) => [number, number] | null,
  internalFormat: number = gl.RG32F,
  sentinel = MISSING_FLOAT_SENTINEL
): WebGLTexture {
  const data = new Float32Array(2 * grid.nx * grid.ny)
  for (let row = 0; row < grid.ny; row++) {
    for (let column = 0; column < grid.nx; column++) {
      const value = f(grid.x0 + column * grid.dx, grid.y0 + row * grid.dy)
      const i = 2 * (row * grid.nx + column)
      data[i] = value ? value[0] : sentinel
      data[i + 1] = value ? value[1] : sentinel
    }
  }
  const texture = gl.createTexture()
  if (!texture) throw new Error('Failed to create texture.')
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, grid.nx, grid.ny)
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    grid.nx,
    grid.ny,
    gl.RG,
    gl.FLOAT,
    data
  )
  gl.bindTexture(gl.TEXTURE_2D, null)
  return texture
}

/** Creates a caller-owned RG8 velocity texture with offset/scale encoding. */
function createRG8VelocityTexture(
  gl: WebGL2RenderingContext,
  grid: RegularGrid,
  f: (lon: number, lat: number) => [number, number] | null,
  uScale: number,
  uOffset: number,
  vScale: number,
  vOffset: number
): WebGLTexture {
  const data = new Uint8Array(2 * grid.nx * grid.ny)
  for (let row = 0; row < grid.ny; row++) {
    for (let column = 0; column < grid.nx; column++) {
      const value = f(grid.x0 + column * grid.dx, grid.y0 + row * grid.dy)
      const i = 2 * (row * grid.nx + column)
      if (!value) {
        data[i] = 255
        data[i + 1] = 255
      } else {
        data[i] = Math.min(
          254,
          Math.max(0, Math.round(((value[0] - uOffset) / uScale) * 255))
        )
        data[i + 1] = Math.min(
          254,
          Math.max(0, Math.round(((value[1] - vOffset) / vScale) * 255))
        )
      }
    }
  }
  const texture = gl.createTexture()
  if (!texture) throw new Error('Failed to create texture.')
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG8, grid.nx, grid.ny)
  const previousAlignment = gl.getParameter(gl.UNPACK_ALIGNMENT) as number
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    grid.nx,
    grid.ny,
    gl.RG,
    gl.UNSIGNED_BYTE,
    data
  )
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, previousAlignment)
  gl.bindTexture(gl.TEXTURE_2D, null)
  return texture
}

function globalGrid(spacing = 1): RegularGrid {
  return {
    crs: 'EPSG:4326',
    nx: Math.round(360 / spacing),
    ny: Math.round(180 / spacing) + 1,
    x0: -180 + spacing / 2,
    y0: 90,
    dx: spacing,
    dy: -spacing
  }
}

test.each([
  {
    name: 'RG32F',
    format: 'RG32F' as const,
    sentinel: MISSING_FLOAT_SENTINEL,
    missingThreshold: undefined
  },
  {
    name: 'RG16F with MISSING_FLOAT_SENTINEL',
    format: 'RG16F' as const,
    sentinel: MISSING_FLOAT_SENTINEL,
    missingThreshold: undefined
  },
  {
    name: 'RG16F with custom threshold',
    format: 'RG16F' as const,
    sentinel: -65504,
    missingThreshold: -65000
  }
])(
  'accepts a caller-owned float texture ($name) and spawns only on wet cells',
  async ({ format, sentinel, missingThreshold }) => {
    const gl = createContext()
    const numParticles = 2000
    const options = createOptions({ maxAge: 5, speedFactor: 0.1 })
    const grid = globalGrid(1)
    const texture = createFloatVelocityTexture(
      gl,
      grid,
      lon => (lon > 0 ? [6, 0] : null),
      format === 'RG32F' ? gl.RG32F : gl.RG16F,
      sentinel
    )
    const field: VelocityTextureField = {
      grid,
      texture,
      encoding:
        missingThreshold === undefined
          ? { type: 'float' }
          : { type: 'float', missingThreshold },
      maxVelocity: [6, 0]
    }
    const visualiser = await createVisualiser(
      gl,
      numParticles,
      options,
      createColormap()
    )
    visualiser.setVelocityField(field, true)
    // Purely geometric spawn table: valid across the entire globe, no CPU masking.
    visualiser.setView(worldView(5000))
    visualiser.start()

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    visualiser.renderFrame(1 / 60)

    const { data } = readParticles(gl, visualiser, numParticles)
    let liveCount = 0
    for (let i = 0; i < numParticles; i++) {
      const u = data[4 * i + 2]!
      const v = data[4 * i + 3]!
      if (u === 0 && v === 0) continue
      liveCount++
      expect(data[4 * i]!).toBeGreaterThan(-0.02)
      expect(u).toBeCloseTo(6 * options.speedFactor, 3)
      expect(Math.abs(v)).toBeLessThan(1e-3)
    }
    expect(liveCount).toBeGreaterThan(0.95 * numParticles)

    // Composite draws only in the eastern half.
    const pixels = new Uint8Array(4 * WIDTH * HEIGHT)
    gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    const alphaAt = (x: number, y: number) => pixels[4 * (y * WIDTH + x) + 3]!
    expect(alphaAt(WIDTH / 4, HEIGHT / 2)).toBe(0)
    expect(alphaAt((3 * WIDTH) / 4, HEIGHT / 2)).toBeGreaterThan(0)

    expect(gl.getError()).toBe(gl.NO_ERROR)
    visualiser.destruct()
    // Caller still owns the texture after destruct().
    expect(gl.isTexture(texture)).toBe(true)
    gl.deleteTexture(texture)
  }
)

test('accepts a caller-owned RG8 texture with offset and scale decoding', async () => {
  const gl = createContext()
  const numParticles = 2000
  const options = createOptions({ maxAge: 5, speedFactor: 0.1 })
  const grid = globalGrid(1)
  const uScale = 20
  const uOffset = -10
  const vScale = 20
  const vOffset = -10
  const texture = createRG8VelocityTexture(
    gl,
    grid,
    lon => (lon < 0 ? [-4, 8] : null),
    uScale,
    uOffset,
    vScale,
    vOffset
  )
  const field: VelocityTextureField = {
    grid,
    texture,
    encoding: { type: 'rg8', uScale, uOffset, vScale, vOffset }
  }
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    options,
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  visualiser.setView(worldView(5000))
  visualiser.start()
  visualiser.renderFrame(1 / 60)

  const { data } = readParticles(gl, visualiser, numParticles)
  let liveCount = 0
  for (let i = 0; i < numParticles; i++) {
    const u = data[4 * i + 2]!
    const v = data[4 * i + 3]!
    if (u === 0 && v === 0) continue
    liveCount++
    // All live particles are in the western hemisphere.
    expect(data[4 * i]!).toBeLessThan(0.02)
    expect(Math.abs(u - -4 * options.speedFactor)).toBeLessThan(0.02)
    expect(Math.abs(v - 8 * options.speedFactor)).toBeLessThan(0.02)
  }
  expect(liveCount).toBeGreaterThan(0.95 * numParticles)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  expect(gl.isTexture(texture)).toBe(true)
  gl.deleteTexture(texture)
})

test('preserves caller-owned textures on replacement and destruct while deleting chunk textures', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    64,
    createOptions(),
    createColormap()
  )
  const internals = visualiser as unknown as VisualiserInternals
  const grid = globalGrid(10)

  // 1. CPU chunk: owned by visualiser.
  visualiser.setVelocityField(
    globalField(() => [1, 0], 10),
    true
  )
  const chunkTex1 = internals.velocityTexture!
  expect(gl.isTexture(chunkTex1)).toBe(true)

  const upload = vi.spyOn(gl, 'texSubImage2D')
  visualiser.setVelocityField(globalField(() => [2, 0], 10), false)
  expect(internals.velocityTexture).toBe(chunkTex1)
  expect(upload).toHaveBeenCalledWith(
    gl.TEXTURE_2D, 0, 0, 0, grid.nx, grid.ny, gl.RG, gl.FLOAT, expect.any(Float32Array)
  )
  upload.mockRestore()

  // 2. Replace with caller-owned texture 1: chunkTex1 must be deleted.
  const extTex1 = createFloatVelocityTexture(gl, grid, () => [2, 0])
  visualiser.setVelocityField({ grid, texture: extTex1, maxVelocity: 2 }, false)
  expect(gl.isTexture(chunkTex1)).toBe(false)
  expect(gl.isTexture(extTex1)).toBe(true)

  // 3. Replace with caller-owned texture 2: extTex1 must NOT be deleted.
  const extTex2 = createFloatVelocityTexture(gl, grid, () => [3, 0])
  visualiser.setVelocityField({ grid, texture: extTex2, maxVelocity: 3 }, false)
  expect(gl.isTexture(extTex1)).toBe(true)
  expect(gl.isTexture(extTex2)).toBe(true)

  // 4. Replace with another CPU chunk: extTex2 must NOT be deleted.
  visualiser.setVelocityField(
    globalField(() => [4, 0], 10),
    false
  )
  const chunkTex2 = internals.velocityTexture!
  expect(gl.isTexture(extTex2)).toBe(true)
  expect(gl.isTexture(chunkTex2)).toBe(true)

  // 5. Switch back to extTex1 and destruct: chunkTex2 deleted, extTex1 preserved.
  visualiser.setVelocityField({ grid, texture: extTex1, maxVelocity: 2 }, false)
  expect(gl.isTexture(chunkTex2)).toBe(false)
  visualiser.destruct()
  expect(gl.isTexture(extTex1)).toBe(true)
  expect(gl.isTexture(extTex2)).toBe(true)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  gl.deleteTexture(extTex1)
  gl.deleteTexture(extTex2)
})

test('updates a caller-owned texture in place without recreating the domain mesh or resetting particles', async () => {
  const gl = createContext()
  const numParticles = 500
  const options = createOptions({ maxAge: 10, speedFactor: 0.1 })
  const grid = globalGrid(10)
  const texture = createFloatVelocityTexture(gl, grid, () => [8, 0])
  const field: VelocityTextureField = { grid, texture, maxVelocity: [8, 8] }

  const visualiser = await createVisualiser(
    gl,
    numParticles,
    options,
    createColormap()
  )
  const internals = visualiser as unknown as VisualiserInternals
  visualiser.setVelocityField(field, true)
  const initialMeshVao = internals.meshVertexArray
  visualiser.setView(worldView(5000))
  visualiser.start()

  visualiser.renderFrame(1 / 60)
  const before = readParticles(gl, visualiser, numParticles)

  // Overwrite the texture in place with northward velocity, same grid.
  const updated = new Float32Array(2 * grid.nx * grid.ny)
  for (let i = 0; i < grid.nx * grid.ny; i++) {
    updated[2 * i] = 0
    updated[2 * i + 1] = 8
  }
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    grid.nx,
    grid.ny,
    gl.RG,
    gl.FLOAT,
    updated
  )
  gl.bindTexture(gl.TEXTURE_2D, null)

  visualiser.setVelocityField(field, false)
  expect(internals.meshVertexArray).toBe(initialMeshVao)
  expect(gl.isTexture(texture)).toBe(true)

  const dt = 1 / 60
  visualiser.renderFrame(dt)
  const after = readParticles(gl, visualiser, numParticles)

  let continuedCount = 0
  for (let i = 0; i < numParticles; i++) {
    if (Math.abs(after.ages[i]! - before.ages[i]! - dt) > 1e-5) continue
    // A particle spawned right at +85.05° N can step past Mercator's limit and
    // go dormant on its first northward step.
    if (after.data[4 * i + 2] === 0 && after.data[4 * i + 3] === 0) continue
    continuedCount++
    expect(Math.abs(after.data[4 * i + 2]!)).toBeLessThan(1e-3)
    expect(after.data[4 * i + 3]).toBeCloseTo(8 * options.speedFactor, 3)
  }
  expect(continuedCount).toBeGreaterThan(0.9 * numParticles)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('spawns particles inside a narrow channel far thinner than one spawn-table cell', async () => {
  const gl = createContext()
  const numParticles = 2000
  const options = createOptions({ maxAge: 5, speedFactor: 0.1 })
  // Channel spanning 5° of longitude (~1.39% of the 360° viewport, < 0.5 cells
  // of the 32×32 geometric spawn table), with dry land everywhere else.
  const channelWest = 20
  const channelEast = 25
  const grid = globalGrid(0.5)
  const texture = createFloatVelocityTexture(gl, grid, lon =>
    lon >= channelWest && lon <= channelEast ? [0, 10] : null
  )

  const visualiser = await createVisualiser(
    gl,
    numParticles,
    options,
    createColormap()
  )
  visualiser.setVelocityField({ grid, texture, maxVelocity: 10 }, true)
  // Coarse 32×32 purely geometric spawn table (all cells w = 1).
  visualiser.setView({ ...worldView(5000), spawnTable: worldSpawnTable(32) })
  visualiser.start()

  visualiser.renderFrame(1 / 60)
  const { data } = readParticles(gl, visualiser, numParticles)

  let liveCount = 0
  const deg = 180 / Math.PI
  for (let i = 0; i < numParticles; i++) {
    const u = data[4 * i + 2]!
    const v = data[4 * i + 3]!
    if (u === 0 && v === 0) continue
    liveCount++
    const lonDeg = data[4 * i]! * deg
    // Nearest-cell half-spacing tolerance (0.25°) on each bank.
    expect(lonDeg).toBeGreaterThanOrEqual(channelWest - 0.5)
    expect(lonDeg).toBeLessThanOrEqual(channelEast + 0.5)
    expect(v).toBeCloseTo(10 * options.speedFactor, 3)
  }
  // Even on frame 1, the GPU importance pyramid places nearly all particles in
  // the 1.39%-wide channel instead of wasting attempts on dry land.
  expect(liveCount).toBeGreaterThan(0.85 * numParticles)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('keeps all particles dormant when no wet cells are visible', async () => {
  const gl = createContext()
  const numParticles = 500
  const grid = globalGrid(10)
  const texture = createFloatVelocityTexture(gl, grid, () => null)

  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions(),
    createColormap()
  )
  visualiser.setVelocityField({ grid, texture, maxVelocity: 1 }, true)
  visualiser.setView(worldView(5000))
  visualiser.start()
  visualiser.renderFrame(1 / 60)

  const { data } = readParticles(gl, visualiser, numParticles)
  for (let i = 0; i < numParticles; i++) {
    expect(data[4 * i + 2]).toBe(0)
    expect(data[4 * i + 3]).toBe(0)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('weights GPU spawning by world-copy acceptance in the geometric spawn table', async () => {
  const gl = createContext()
  const numParticles = 20000
  const field = globalField(() => [1, 0], 2)
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions({ maxAge: 1e9 }),
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  // Left half shown in 2 world copies (w = 0.5); right half shown once (w = 1).
  const table = worldSpawnTable(32)
  for (let row = 0; row < table.height; row++) {
    for (let col = 0; col < table.width / 2; col++) {
      table.data[4 * (row * table.width + col) + 3] = 0.5
    }
  }
  visualiser.setView({ ...worldView(1), spawnTable: table })
  visualiser.start()
  propagate(visualiser, 1e-6, 1)

  const { data } = readParticles(gl, visualiser, numParticles)
  let westCount = 0
  let eastCount = 0
  for (let i = 0; i < numParticles; i++) {
    if (data[4 * i + 2] === 0 && data[4 * i + 3] === 0) continue
    if (data[4 * i]! < 0) westCount++
    else eastCount++
  }
  // Right half has 2× the acceptance weight of the left half.
  const ratio = eastCount / westCount
  expect(ratio).toBeGreaterThan(1.85)
  expect(ratio).toBeLessThan(2.15)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('GeographicStreamlineLayer builds spawn table geometrically and skips rebuilds on time updates', async () => {
  const gl = createContext()
  const unproject = vi.fn(([x, y]: [number, number]) => {
    const lon = (x / WIDTH - 0.5) * 360
    const mercY = y / HEIGHT
    const lat =
      (Math.atan(Math.sinh(Math.PI * (1 - 2 * mercY))) * 180) / Math.PI
    return {
      lng: lon,
      lat,
      distanceTo(other: { lng: number; lat: number }) {
        return Math.abs(other.lng - lon) * 111320
      }
    }
  })
  const project = vi.fn(({ lng, lat }: { lng: number; lat: number }) => {
    const phi = (lat * Math.PI) / 180
    const mercY =
      0.5 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / (2 * Math.PI)
    return { x: (lng / 360 + 0.5) * WIDTH, y: mercY * HEIGHT }
  })
  const canvas = { clientWidth: WIDTH, clientHeight: HEIGHT }
  const on = vi.fn<(event: string, handler: () => void) => void>()
  const mockMap = {
    getCanvas: vi.fn(() => canvas),
    on,
    off: vi.fn(),
    unproject,
    project,
    triggerRepaint: vi.fn()
  } as unknown as MapLibreMap

  // Purely geometric buildSpawnTable produces valid unit vectors without any field.
  const table = buildSpawnTable(mockMap, WIDTH, HEIGHT, 8)
  expect(table.width).toBe(8)
  expect(table.height).toBe(8)
  for (let i = 0; i < 64; i++) {
    expect(table.data[4 * i + 3]).toBe(1)
  }
  unproject.mockClear()

  const layer = new GeographicStreamlineLayer('test-geo', {
    numParticles: 256,
    colormap: createColormap(),
    visualiserOptions: createOptions(),
    spawnTableSize: 8
  })
  await expect(layer.setVisualiserOptions({ trailResolutionScale: 0 }))
    .rejects.toThrow(RangeError)
  layer.onAdd(mockMap, gl)
  await layer.waitForInitialisation()
  await layer.visualiser!.prepare(mercatorShaderData)

  const chunk1 = globalField(() => [5, 0], 10)
  const sampleSpy1 = vi.spyOn(chunk1, 'sample')
  layer.setVelocityField(chunk1, true)

  const renderArgs = {
    shaderData: mercatorShaderData,
    defaultProjectionData: worldProjection
  } as unknown as CustomRenderMethodInput

  const globe = {
    ...renderArgs,
    defaultProjectionData: { ...worldProjection, projectionTransition: 1 }
  } as CustomRenderMethodInput
  // Starting on the globe needs only a complete sampler, no geometric table.
  project.mockClear()
  layer.render(gl, globe)
  expect(project).not.toHaveBeenCalled()
  expect(gl.getError()).toBe(gl.NO_ERROR)

  // The first Mercator frame immediately builds the geometric table.
  layer.render(gl, renderArgs)
  const unprojectAfterFrame1 = unproject.mock.calls.length
  expect(project).toHaveBeenCalledTimes(64)
  expect(sampleSpy1).not.toHaveBeenCalled()

  // Time-step update with another chunk: must NOT rebuild the spawn table or call sample().
  const chunk2 = globalField(() => [0, 5], 10)
  const sampleSpy2 = vi.spyOn(chunk2, 'sample')
  layer.setVelocityField(chunk2, false)
  layer.render(gl, renderArgs)
  expect(unproject.mock.calls).toHaveLength(unprojectAfterFrame1)
  expect(sampleSpy2).not.toHaveBeenCalled()

  // Switch to a caller-owned WebGLTexture: still no spawn-table rebuild, and
  // the texture survives layer.onRemove().
  const grid = globalGrid(10)
  const extTex = createFloatVelocityTexture(gl, grid, () => [3, 4])
  layer.setVelocityField({ grid, texture: extTex, maxVelocity: 5 }, false)
  layer.render(gl, renderArgs)
  expect(unproject.mock.calls).toHaveLength(unprojectAfterFrame1)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  const internals = layer.visualiser as unknown as {
    updateSpawnPyramid(): void
    uploadSpawnTable(table: SpawnTable): void
  }
  const upload = vi.spyOn(internals, 'uploadSpawnTable')
  const refresh = vi.spyOn(internals, 'updateSpawnPyramid')
  project.mockClear()
  layer.render(gl, globe)
  expect(refresh).toHaveBeenCalledTimes(1)
  const matrix = Float64Array.from(worldProjection.mainMatrix)
  matrix[12] = matrix[12]! + 0.01
  globe.defaultProjectionData.mainMatrix = matrix
  layer.render(gl, globe)
  expect(refresh).toHaveBeenCalledTimes(1)
  layer.render(gl, globe)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(project).not.toHaveBeenCalled()
  expect(upload).not.toHaveBeenCalled()

  layer.render(gl, renderArgs)
  expect(project).toHaveBeenCalledTimes(64)
  expect(upload).toHaveBeenCalledTimes(1)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  expect(mockMap.getCanvas).toHaveBeenCalledTimes(1)

  const resize = on.mock.calls.find(([event]) => event === 'resize')![1]
  canvas.clientWidth = WIDTH / 2
  canvas.clientHeight = HEIGHT / 2
  resize()
  unproject.mockClear()
  layer.render(gl, renderArgs)
  expect(unproject).toHaveBeenCalledWith([WIDTH / 4 - 0.5, HEIGHT / 4])
  expect(upload).toHaveBeenCalledTimes(2)
  expect(mockMap.getCanvas).toHaveBeenCalledTimes(2)
  layer.onRemove()
  expect(mockMap.off).toHaveBeenCalledWith('resize', resize)
  expect(gl.isTexture(extTex)).toBe(true)
  gl.deleteTexture(extTex)
})

test('rejects invalid VelocityTextureField descriptors without corrupting state', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    64,
    createOptions(),
    createColormap()
  )
  const grid = globalGrid(10)
  const texture = createFloatVelocityTexture(gl, grid, () => [1, 0])

  expect(() =>
    visualiser.setVelocityField(
      { grid, texture: null as unknown as WebGLTexture },
      true
    )
  ).toThrow()
  expect(() =>
    visualiser.setVelocityField({ grid: { ...grid, dx: -1 }, texture }, true)
  ).toThrow()
  expect(() =>
    visualiser.setVelocityField(
      {
        grid,
        texture,
        encoding: {
          type: 'rg8',
          uScale: NaN,
          uOffset: 0,
          vScale: 1,
          vOffset: 0
        }
      },
      true
    )
  ).toThrow()
  expect(() =>
    visualiser.setVelocityField({ grid, texture, maxVelocity: -1 }, true)
  ).toThrow()
  expect(() =>
    visualiser.setVelocityField({ grid, texture, maxVelocity: [1, NaN] }, true)
  ).toThrow()
  expect(() =>
    visualiser.setVelocityField(
      {
        grid,
        texture,
        encoding: { type: 'float', missingThreshold: Infinity }
      },
      true
    )
  ).toThrow()

  expect(gl.isTexture(texture)).toBe(true)
  visualiser.destruct()
  expect(visualiser.isInitialised).toBe(false)
  expect(() => visualiser.setVelocityField({ grid, texture }, true)).toThrow()
  gl.deleteTexture(texture)
})

test('fades the entire trail texture on a frame that rebuilds the spawn pyramid', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({ fadeAmountPerSecond: 30, particleSize: 1 }),
    createColormap(20)
  )
  const grid = globalGrid(10)
  const texture = createFloatVelocityTexture(gl, grid, () => [5, 0])
  visualiser.setVelocityField({ grid, texture, maxVelocity: 5 }, true)
  visualiser.setView(worldView(5000))
  visualiser.start()

  // First frame builds the pyramid cleanly.
  visualiser.renderFrame(1 / 60)

  const internals = visualiser as unknown as VisualiserInternals
  if (!internals.fadeRenderer) throw new Error('Fade renderer not initialised.')

  // Fill the entire trail texture with opaque white, then update the velocity
  // field in place without resetting particles (marking the pyramid stale).
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
  gl.clearColor(1, 1, 1, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  visualiser.setVelocityField({ grid, texture, maxVelocity: 5 }, false)
  visualiser.setView({ ...worldView(5000), cameraChanged: false })
  // Fade by 0.5 (fadeAmountPerSecond=30 * dt=1/60) without moving the camera.
  visualiser.renderFrame(1 / 60)

  // Sample several pixels away from (0, 0) in the trail texture to confirm the
  // full viewport was faded rather than only the 1x1 pyramid root corner.
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
  const sample = new Uint8Array(4)
  const points: Array<[number, number]> = [
    [WIDTH / 2, HEIGHT / 2],
    [WIDTH - 10, HEIGHT - 10],
    [WIDTH / 4, (3 * HEIGHT) / 4]
  ]
  for (const [x, y] of points) {
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sample)
    expect(sample[3]!).toBeLessThan(200)
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('rebuilds spawn pyramid when an external texture wet mask changes in place', async () => {
  const gl = createContext()
  const numParticles = 1000
  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions({ maxAge: 0.5 }),
    createColormap(20)
  )
  const grid = globalGrid(10)
  // Initially only the eastern hemisphere is wet.
  const texture = createFloatVelocityTexture(gl, grid, lon =>
    lon > 20 ? [5, 0] : [MISSING_FLOAT_SENTINEL, MISSING_FLOAT_SENTINEL]
  )
  visualiser.setVelocityField({ grid, texture, maxVelocity: 5 }, true)
  visualiser.setView(worldView(5000))
  visualiser.start()

  for (let frame = 0; frame < 10; frame++) visualiser.renderFrame(1 / 60)
  const eastBatch = readParticles(gl, visualiser, numParticles)
  let eastCount = 0
  for (let i = 0; i < numParticles; i++) {
    if (eastBatch.data[4 * i + 2] !== 0 || eastBatch.data[4 * i + 3] !== 0) {
      expect(eastBatch.data[4 * i]!).toBeGreaterThan(0)
      eastCount++
    }
  }
  expect(eastCount).toBeGreaterThan(numParticles * 0.5)

  // Mutate the same WebGLTexture in place so only the western hemisphere is wet.
  const updated = new Float32Array(grid.nx * grid.ny * 2)
  for (let row = 0; row < grid.ny; row++) {
    for (let col = 0; col < grid.nx; col++) {
      const lon = grid.x0 + col * grid.dx
      const offset = 2 * (row * grid.nx + col)
      if (lon < -20) {
        updated[offset] = 5
        updated[offset + 1] = 0
      } else {
        updated[offset] = MISSING_FLOAT_SENTINEL
        updated[offset + 1] = MISSING_FLOAT_SENTINEL
      }
    }
  }
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    grid.nx,
    grid.ny,
    gl.RG,
    gl.FLOAT,
    updated
  )
  gl.bindTexture(gl.TEXTURE_2D, null)

  // Notify visualiser without resetting particles; existing eastern particles
  // become dormant on dry land and respawn into the newly wet western hemisphere.
  visualiser.setVelocityField({ grid, texture, maxVelocity: 5 }, false)
  for (let frame = 0; frame < 15; frame++) visualiser.renderFrame(1 / 60)

  const westBatch = readParticles(gl, visualiser, numParticles)
  let westCount = 0
  for (let i = 0; i < numParticles; i++) {
    if (westBatch.data[4 * i + 2] !== 0 || westBatch.data[4 * i + 3] !== 0) {
      expect(westBatch.data[4 * i]!).toBeLessThan(0)
      westCount++
    }
  }
  expect(westCount).toBeGreaterThan(numParticles * 0.5)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('VelocityTextureField handles omitted maxVelocity and maxVelocity = 0', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    128,
    createOptions(),
    createColormap(20)
  )
  const grid = globalGrid(10)
  const texture = createFloatVelocityTexture(gl, grid, () => [5, 0])
  const internals = visualiser as unknown as VisualiserInternals

  // Omitting maxVelocity falls back to colormap.end (20) for substep dtMin.
  visualiser.setVelocityField({ grid, texture }, true)
  expect(Number.isFinite(internals.dtMin)).toBe(true)
  expect(internals.dtMin).toBeGreaterThan(0)

  // maxVelocity: 0 produces dtMin = Infinity (no substepping) without errors.
  visualiser.setVelocityField({ grid, texture, maxVelocity: 0 }, false)
  expect(internals.dtMin).toBe(Infinity)

  visualiser.setView(worldView(5000))
  visualiser.start()
  visualiser.renderFrame(1 / 60)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  visualiser.destruct()
  gl.deleteTexture(texture)
})

test('MagnitudeColoredParticles blends without double-premultiplication and respects particleOverlayOpacity', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({
      style: StreamlineStyle.MagnitudeColoredParticles
    }),
    createColormap(20)
  )
  visualiser.setVelocityField(
    globalField(() => [20, 0]),
    true
  )
  visualiser.setView(worldView(5000))

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)
  if (!programs) throw new Error('Programs are not ready.')
  if (!internals.fadeRenderer) throw new Error('Fade renderer not initialised.')

  // Fill the trail texture with a half-faded alpha (128/255).
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
  gl.clearColor(1, 1, 1, 128 / 255)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  await assertMagnitudeColoredParticleBlending({
    gl,
    width: WIDTH,
    height: HEIGHT,
    drawComposite: () => internals.drawComposite(programs),
    setOpacity: particleOverlayOpacity =>
      visualiser.updateOptions({ particleOverlayOpacity })
  })

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('ParticlesOnly and MagnitudeColoredParticles early-out on empty trails and mask missing velocity', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({
      style: StreamlineStyle.ParticlesOnly,
      particleColor: '#2080e0',
      particleOverlayOpacity: 0.5
    }),
    createColormap(20)
  )
  // Missing in the western hemisphere, valid 20 m/s eastward in the eastern half.
  visualiser.setVelocityField(
    globalField(lon => (lon > 0 ? [20, 0] : [Number.NaN, Number.NaN])),
    true
  )
  visualiser.setView(worldView(5000, false))

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)
  if (!programs) throw new Error('Programs are not ready.')
  if (!internals.fadeRenderer) throw new Error('Fade renderer not initialised.')

  const setTrail = (color: [number, number, number, number]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer!.framebuffer)
    gl.clearColor(...color)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }
  const renderOn = (bg: [number, number, number, number]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, WIDTH, HEIGHT)
    gl.clearColor(...bg)
    gl.clear(gl.COLOR_BUFFER_BIT)
    internals.drawComposite(programs)
  }
  const readPixel = (x: number, y: number): [number, number, number] => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return [pixel[0]!, pixel[1]!, pixel[2]!]
  }

  // Empty trail texture: transparent everywhere, and no magnitude cache allocated.
  setTrail([0, 0, 0, 0])
  renderOn([0, 1, 0, 1])
  expect(readPixel(WIDTH / 4, HEIGHT / 2)).toEqual([0, 255, 0])
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([0, 255, 0])
  expect(internals.magnitudeTexture).toBeNull()

  // Full trail texture: draws particleColor at particleOverlayOpacity on wet
  // cells only, independent of colormap.
  setTrail([1, 1, 1, 1])
  renderOn([0, 0, 0, 1])
  expect(readPixel(WIDTH / 4, HEIGHT / 2)).toEqual([0, 0, 0])
  const eastPixel = readPixel((3 * WIDTH) / 4, HEIGHT / 2)
  expect(Math.abs(eastPixel[0] - Math.round(32 * 0.5))).toBeLessThanOrEqual(1)
  expect(Math.abs(eastPixel[1] - Math.round(128 * 0.5))).toBeLessThanOrEqual(1)
  expect(Math.abs(eastPixel[2] - Math.round(224 * 0.5))).toBeLessThanOrEqual(1)

  const yellowColormap = new Colormap(
    [0, 20],
    [
      { r: 255, g: 255, b: 0 },
      { r: 255, g: 255, b: 0 }
    ]
  )
  visualiser.setColorMap(yellowColormap)
  renderOn([0, 0, 0, 1])
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual(eastPixel)

  // Switch to MagnitudeColoredParticles: empty trail stays transparent, full
  // trail uses colormap on wet cells only, and still allocates no magnitude cache.
  await visualiser.updateOptions({
    style: StreamlineStyle.MagnitudeColoredParticles,
    particleOverlayOpacity: 1.0
  })
  setTrail([0, 0, 0, 0])
  renderOn([0, 1, 0, 1])
  expect(readPixel(WIDTH / 4, HEIGHT / 2)).toEqual([0, 255, 0])
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([0, 255, 0])

  setTrail([1, 1, 1, 1])
  renderOn([0, 0, 0, 1])
  expect(readPixel(WIDTH / 4, HEIGHT / 2)).toEqual([0, 0, 0])
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([255, 255, 0])
  expect(internals.magnitudeTexture).toBeNull()

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test.each([
  {
    name: 'LightParticlesOnMagnitude',
    style: StreamlineStyle.LightParticlesOnMagnitude
  },
  {
    name: 'DarkParticlesOnMagnitude',
    style: StreamlineStyle.DarkParticlesOnMagnitude
  },
  {
    name: 'half-resolution trails',
    style: StreamlineStyle.LightParticlesOnMagnitude,
    trailResolutionScale: 0.5
  },
  { name: 'ColoredParticles', style: StreamlineStyle.ColoredParticles }
])(
  'caches the magnitude background when stationary for $name and matches uncached output pixel-for-pixel',
  async ({ style, trailResolutionScale = 1 }) => {
    // Match the single-sample cache at the regional mesh edges.
    const gl = createContext(false)
    const visualiser = await createVisualiser(
      gl,
      16,
      createOptions({ style, particleOverlayOpacity: 0.75, trailResolutionScale }),
      createColormap(20)
    )
    // Eastern hemisphere with exact colormap endpoints and western missing mask.
    const field = globalField(lon => {
      if (lon < 0) return [Number.NaN, Number.NaN]
      return lon < 90 ? [0, 0] : [20, 0]
    })
    visualiser.setVelocityField(field, true)

    const internals = visualiser as unknown as VisualiserInternals
    const programs = internals.programs.get(mercatorShaderData)
    if (!programs) throw new Error('Programs are not ready.')
    if (!internals.fadeRenderer)
      throw new Error('Fade renderer not initialised.')

    // Deterministic non-empty trail texture.
    gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
    gl.clearColor(0.2, 0.8, 0.4, 128 / 255)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    const drawElementsSpy = vi.spyOn(gl, 'drawElements')
    const drawArraysSpy = vi.spyOn(gl, 'drawArrays')

    const renderAndRead = (cameraChanged: boolean) => {
      visualiser.setView(worldView(5000, cameraChanged))
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, WIDTH, HEIGHT)
      gl.clearColor(0.1, 0.2, 0.3, 1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      internals.drawComposite(programs)
      const pixels = new Uint8Array(4 * WIDTH * HEIGHT)
      gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      return pixels
    }

    // Moving camera renders directly with no cache allocation.
    const uncached = renderAndRead(true)
    expect(drawElementsSpy.mock.calls[0]?.[1]).toBe(6)
    expect(drawElementsSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysSpy).not.toHaveBeenCalled()
    expect(internals.magnitudeTexture).toBeNull()
    expect(internals.isMagnitudeCacheValid).toBe(false)

    // First stationary frame populates the magnitude cache and composites it.
    drawElementsSpy.mockClear()
    drawArraysSpy.mockClear()
    const cachedFrame1 = renderAndRead(false)
    expect(drawElementsSpy).toHaveBeenCalledTimes(1)
    expect(drawArraysSpy).toHaveBeenCalledWith(gl.TRIANGLES, 0, 3)
    expect(internals.magnitudeTexture).not.toBeNull()
    expect(internals.isMagnitudeCacheValid).toBe(true)
    expect(cachedFrame1).toEqual(uncached)

    // Second stationary frame reuses the cache with zero mesh draw calls.
    drawElementsSpy.mockClear()
    drawArraysSpy.mockClear()
    const cachedFrame2 = renderAndRead(false)
    expect(drawElementsSpy).not.toHaveBeenCalled()
    expect(drawArraysSpy).toHaveBeenCalledWith(gl.TRIANGLES, 0, 3)
    expect(cachedFrame2).toEqual(uncached)

    visualiser.setVelocityField(regionalOverlayField(), true)
    const withoutOverlay = renderAndRead(false)
    await visualiser.updateOptions({ boundaryOverlay: true })
    const withOverlay = renderAndRead(false)
    expect(withOverlay).not.toEqual(withoutOverlay)
    drawElementsSpy.mockClear()
    expect(renderAndRead(false)).toEqual(withOverlay)
    expect(drawElementsSpy).not.toHaveBeenCalled()
    expect(renderAndRead(true)).toEqual(withOverlay)
    expect(renderAndRead(false)).toEqual(withOverlay)
    await visualiser.updateOptions({ boundaryOverlay: false })
    expect(renderAndRead(false)).toEqual(withoutOverlay)

    // Also verify a smooth spatial gradient matches pixel-for-pixel with empty trails.
    const gradientField = globalField(lon =>
      lon > 0 ? [(lon / 180) * 20, 0] : [Number.NaN, Number.NaN]
    )
    visualiser.setVelocityField(gradientField, true)
    gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    const gradientUncached = renderAndRead(true)
    const gradientCached = renderAndRead(false)
    expect(gradientCached).toEqual(gradientUncached)

    expect(gl.getError()).toBe(gl.NO_ERROR)
    visualiser.destruct()
  }
)

test('invalidates the magnitude background cache on camera, field, colormap, worldCopies, projection, resize, and style changes, and cleans up in destruct', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({ style: StreamlineStyle.LightParticlesOnMagnitude }),
    createColormap(20)
  )
  // Eastern hemisphere at 0 m/s (blue), western missing.
  visualiser.setVelocityField(
    globalField(lon => (lon > 0 ? [0, 0] : [Number.NaN, Number.NaN]), 2),
    true
  )

  const internals = visualiser as unknown as VisualiserInternals
  if (!internals.fadeRenderer) throw new Error('Fade renderer not initialised.')
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  const drawElementsSpy = vi.spyOn(gl, 'drawElements')
  const drawArraysSpy = vi.spyOn(gl, 'drawArrays')

  const renderComposite = (
    view: GeographicView,
    bg: [number, number, number, number] = [0, 0, 0, 0],
    viewportWidth = WIDTH,
    viewportHeight = HEIGHT
  ) => {
    const programs = internals.programs.get(view.shaderData)
    if (!programs) throw new Error('Programs are not ready.')
    visualiser.setView(view)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, viewportWidth, viewportHeight)
    gl.clearColor(...bg)
    gl.clear(gl.COLOR_BUFFER_BIT)
    internals.drawComposite(programs)
  }
  const readPixel = (
    x: number,
    y: number
  ): [number, number, number, number] => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return [pixel[0]!, pixel[1]!, pixel[2]!, pixel[3]!]
  }

  // Frame 1 (stationary): populates cache; east is blue, west is transparent.
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(internals.isMagnitudeCacheValid).toBe(true)
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([0, 0, 255, 255])
  expect(readPixel(WIDTH / 4, HEIGHT / 2)).toEqual([0, 0, 0, 0])

  // Frame 2 (stationary): cache hit, no mesh draw.
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).not.toHaveBeenCalled()

  // 1. Camera change invalidates cache and renders directly without FBO pass.
  drawElementsSpy.mockClear()
  drawArraysSpy.mockClear()
  renderComposite(worldView(5000, true))
  expect(internals.isMagnitudeCacheValid).toBe(false)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(drawArraysSpy).not.toHaveBeenCalled()

  // Next stationary frame rebuilds cache, then subsequent frame hits cache.
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(internals.isMagnitudeCacheValid).toBe(true)
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).not.toHaveBeenCalled()

  // 2. Velocity field change invalidates cache.
  visualiser.setVelocityField(
    globalField(lon => (lon > 0 ? [20, 0] : [Number.NaN, Number.NaN]), 2),
    false
  )
  expect(internals.isMagnitudeCacheValid).toBe(false)
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([255, 0, 0, 255])

  // 3. Colormap change invalidates cache.
  visualiser.setColorMap(
    new Colormap(
      [0, 20],
      [
        { r: 0, g: 0, b: 0 },
        { r: 0, g: 255, b: 0 }
      ]
    )
  )
  expect(internals.isMagnitudeCacheValid).toBe(false)
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false))
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(readPixel((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([0, 255, 0, 255])

  // 4. worldCopies change invalidates cache even when cameraChanged is false.
  drawElementsSpy.mockClear()
  renderComposite({ ...worldView(5000, false), worldCopies: [-1, 1] })
  expect(drawElementsSpy).toHaveBeenCalledTimes(3)
  drawElementsSpy.mockClear()
  renderComposite({ ...worldView(5000, false), worldCopies: [-1, 1] })
  expect(drawElementsSpy).not.toHaveBeenCalled()

  // 5. Projection variant change invalidates cache even when cameraChanged is false.
  const altShaderData: ProjectionShaderData = {
    ...mercatorShaderData,
    variantName: 'mercator-alt'
  }
  await visualiser.prepare(altShaderData)
  drawElementsSpy.mockClear()
  renderComposite({ ...worldView(5000, false), shaderData: altShaderData })
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)

  // 6. Resize deletes old cache texture/FBO and reallocates on next stationary frame.
  const oldCacheTexture = internals.magnitudeTexture
  const oldCacheFbo = internals.magnitudeFramebuffer
  expect(oldCacheTexture).not.toBeNull()
  expect(oldCacheFbo).not.toBeNull()
  visualiser.setDimensions(128, 128)
  expect(gl.isTexture(oldCacheTexture)).toBe(false)
  expect(gl.isFramebuffer(oldCacheFbo)).toBe(false)
  expect(internals.isMagnitudeCacheValid).toBe(false)

  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false), [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(internals.magnitudeTexture).not.toBeNull()
  expect(readPixel(96, 64)).toEqual([0, 255, 0, 255])

  // 7. Switching between magnitude-background styles reuses the cache with zero mesh draws.
  drawElementsSpy.mockClear()
  await visualiser.updateOptions({
    style: StreamlineStyle.DarkParticlesOnMagnitude
  })
  expect(internals.isMagnitudeCacheValid).toBe(true)
  renderComposite(worldView(5000, false), [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).not.toHaveBeenCalled()
  expect(readPixel(96, 64)).toEqual([0, 255, 0, 255])

  drawElementsSpy.mockClear()
  await visualiser.updateOptions({ style: StreamlineStyle.ColoredParticles })
  expect(internals.isMagnitudeCacheValid).toBe(true)
  renderComposite(worldView(5000, false), [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).not.toHaveBeenCalled()
  expect(readPixel(96, 64)).toEqual([0, 255, 0, 255])

  // Switching to a transparent-background style releases cache VRAM and bypasses cache.
  const preTransparentTexture = internals.magnitudeTexture
  const preTransparentFbo = internals.magnitudeFramebuffer
  expect(gl.isTexture(preTransparentTexture)).toBe(true)
  expect(gl.isFramebuffer(preTransparentFbo)).toBe(true)
  await visualiser.updateOptions({ style: StreamlineStyle.ParticlesOnly })
  expect(internals.isMagnitudeCacheValid).toBe(false)
  expect(internals.magnitudeTexture).toBeNull()
  expect(internals.magnitudeFramebuffer).toBeNull()
  expect(gl.isTexture(preTransparentTexture)).toBe(false)
  expect(gl.isFramebuffer(preTransparentFbo)).toBe(false)
  drawElementsSpy.mockClear()
  drawArraysSpy.mockClear()
  renderComposite(worldView(5000, false), [1, 1, 1, 1], 128, 128)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(drawArraysSpy).not.toHaveBeenCalled()
  expect(readPixel(96, 64)).toEqual([255, 255, 255, 255])

  // Switching back to a magnitude-background style repopulates and reuses cache.
  await visualiser.updateOptions({
    style: StreamlineStyle.DarkParticlesOnMagnitude
  })
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false), [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  expect(readPixel(96, 64)).toEqual([0, 255, 0, 255])
  drawElementsSpy.mockClear()
  renderComposite(worldView(5000, false), [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).not.toHaveBeenCalled()

  // 8. Mutating projectionData with cameraChanged: false still invalidates cache.
  const shiftedMatrix = [...worldMatrix]
  shiftedMatrix[12] = -0.5
  const shiftedView: GeographicView = {
    ...worldView(5000, false),
    projectionData: {
      ...worldProjection,
      mainMatrix: shiftedMatrix,
      fallbackMatrix: shiftedMatrix
    }
  }
  drawElementsSpy.mockClear()
  renderComposite(shiftedView, [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)
  drawElementsSpy.mockClear()
  renderComposite(shiftedView, [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).not.toHaveBeenCalled()

  // 9. Calling setView(cameraChanged: true) followed by setView(cameraChanged: false)
  // before drawing still invalidates the cache.
  visualiser.setView({ ...shiftedView, cameraChanged: true })
  expect(internals.isMagnitudeCacheValid).toBe(false)
  drawElementsSpy.mockClear()
  renderComposite(shiftedView, [0, 0, 0, 0], 128, 128)
  expect(drawElementsSpy).toHaveBeenCalledTimes(1)

  // 10. destruct() cleans up all cache WebGL resources.
  const cacheTexture = internals.magnitudeTexture
  const cacheFbo = internals.magnitudeFramebuffer
  const fullscreenVao = internals.fullscreenVertexArray
  const cachedProgram = internals.compositeCachedProgram?.program ?? null
  const magnitudeProgram =
    internals.programs.get(mercatorShaderData)?.magnitude.program ?? null
  expect(gl.isTexture(cacheTexture)).toBe(true)
  expect(gl.isFramebuffer(cacheFbo)).toBe(true)
  expect(gl.isVertexArray(fullscreenVao)).toBe(true)
  expect(gl.isProgram(cachedProgram)).toBe(true)
  expect(gl.isProgram(magnitudeProgram)).toBe(true)

  visualiser.destruct()
  expect(gl.isTexture(cacheTexture)).toBe(false)
  expect(gl.isFramebuffer(cacheFbo)).toBe(false)
  expect(gl.isVertexArray(fullscreenVao)).toBe(false)
  expect(gl.isProgram(cachedProgram)).toBe(false)
  expect(gl.isProgram(magnitudeProgram)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('in-place VelocityTextureField update with setVelocityField invalidates the magnitude cache', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({ style: StreamlineStyle.LightParticlesOnMagnitude }),
    createColormap(20)
  )
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 4,
    ny: 2,
    x0: -135,
    y0: 45,
    dx: 90,
    dy: -90
  }
  const texture = gl.createTexture()!
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, grid.nx, grid.ny)

  const fill = (speed: number) => {
    const data = new Float32Array(2 * grid.nx * grid.ny)
    for (let i = 0; i < grid.nx * grid.ny; i++) {
      data[2 * i] = speed
      data[2 * i + 1] = 0
    }
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      grid.nx,
      grid.ny,
      gl.RG,
      gl.FLOAT,
      data
    )
    gl.bindTexture(gl.TEXTURE_2D, null)
  }
  fill(0)

  const textureField: VelocityTextureField = {
    grid,
    texture,
    encoding: { type: 'float' },
    maxVelocity: 20
  }
  visualiser.setVelocityField(textureField, true)

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)!
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer!.framebuffer)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  const readCentre = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, WIDTH, HEIGHT)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    internals.drawComposite(programs)
    const pixel = new Uint8Array(4)
    gl.readPixels(WIDTH / 2, HEIGHT / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return [pixel[0]!, pixel[1]!, pixel[2]!, pixel[3]!]
  }

  visualiser.setView(worldView(5000, false))
  expect(readCentre()).toEqual([0, 0, 255, 255])

  // Update the caller-owned texture in place and notify via setVelocityField(field, false).
  fill(20)
  visualiser.setVelocityField(textureField, false)
  expect(internals.isMagnitudeCacheValid).toBe(false)
  expect(readCentre()).toEqual([255, 0, 0, 255])

  visualiser.destruct()
  // Caller still owns the texture.
  expect(gl.isTexture(texture)).toBe(true)
  gl.deleteTexture(texture)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('renderFrame reuses the magnitude cache across stationary frames and matches multi-copy uncached output', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    32,
    createOptions({ style: StreamlineStyle.LightParticlesOnMagnitude }),
    createColormap(20)
  )
  visualiser.setVelocityField(
    globalField(lon => (lon > 0 ? [20, 0] : [Number.NaN, Number.NaN]), 4),
    true
  )
  visualiser.start()

  const drawElementsSpy = vi.spyOn(gl, 'drawElements')

  // Multi-copy stationary view via full renderFrame(dt).
  const multiCopyView: GeographicView = {
    ...worldView(5000, false),
    worldCopies: [-1, 1]
  }
  visualiser.setView(multiCopyView)
  visualiser.renderFrame(1 / 60)
  // First stationary frame draws 3 copies into the magnitude cache.
  expect(drawElementsSpy).toHaveBeenCalledTimes(3)

  drawElementsSpy.mockClear()
  visualiser.setView(multiCopyView)
  visualiser.renderFrame(1 / 60)
  // Second stationary frame reuses the cache with 0 mesh drawElements calls.
  expect(drawElementsSpy).not.toHaveBeenCalled()

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('ParticlesOnly has_velocity works for RG8 and EPSG:3857 fields', async () => {
  const gl = createContext()
  const visualiser = await createVisualiser(
    gl,
    16,
    createOptions({
      style: StreamlineStyle.ParticlesOnly,
      particleColor: '#ff0000',
      particleOverlayOpacity: 1.0
    }),
    createColormap(20)
  )
  const worldMetres = 2 * Math.PI * 6378137
  const grid: RegularGrid = {
    crs: 'EPSG:3857',
    nx: 4,
    ny: 2,
    x0: -0.5 * worldMetres + 0.125 * worldMetres,
    y0: 0.25 * worldMetres,
    dx: 0.25 * worldMetres,
    dy: -0.5 * worldMetres
  }
  // Western half missing (R=G=255, A=0), eastern half valid (u=10, v=0).
  const bytes = new Uint8Array(4 * grid.nx * grid.ny)
  for (let row = 0; row < grid.ny; row++) {
    for (let col = 0; col < grid.nx; col++) {
      const idx = 4 * (row * grid.nx + col)
      if (col < 2) {
        bytes[idx] = 255
        bytes[idx + 1] = 255
        bytes[idx + 3] = 0
      } else {
        bytes[idx] = 128
        bytes[idx + 1] = 0
        bytes[idx + 3] = 255
      }
    }
  }
  const texture = gl.createTexture()!
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, grid.nx, grid.ny)
  gl.texSubImage2D(
    gl.TEXTURE_2D,
    0,
    0,
    0,
    grid.nx,
    grid.ny,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    bytes
  )
  gl.bindTexture(gl.TEXTURE_2D, null)

  visualiser.setVelocityField(
    {
      grid,
      texture,
      encoding: { type: 'rg8', uScale: 20, uOffset: 0, vScale: 20, vOffset: 0 }
    },
    true
  )
  visualiser.setView(worldView(5000, false))

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)!
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer!.framebuffer)
  gl.clearColor(1, 1, 1, 1)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  gl.viewport(0, 0, WIDTH, HEIGHT)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  internals.drawComposite(programs)

  const read = (x: number, y: number) => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return [pixel[0]!, pixel[1]!, pixel[2]!, pixel[3]!]
  }
  expect(read(WIDTH / 4, HEIGHT / 2)).toEqual([0, 0, 0, 0])
  expect(read((3 * WIDTH) / 4, HEIGHT / 2)).toEqual([255, 0, 0, 255])

  visualiser.destruct()
  gl.deleteTexture(texture)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('density feedback favours the empty half of a geographic view', async () => {
  const gl = createContext()
  const n = 2048
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ maxAge: 5 }),
    createColormap()
  )
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()
  v.renderFrame(1 / 60)
  const { data, ages } = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) data[4 * i] = -Math.abs(data[4 * i]!)
  writeParticles(v, data, ages)
  await v.updateOptions({ adaptiveDensity: true, densityHeatmap: true })
  v.renderFrame(1 / 60)
  // The unoccupied right half should have a blue overlay.
  const pixel = new Uint8Array(4)
  gl.readPixels(
    (3 * WIDTH) / 4,
    HEIGHT / 2,
    1,
    1,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixel
  )
  expect(pixel[2]! - pixel[0]!).toBeGreaterThan(100)
  ages.fill(6)
  writeParticles(v, data, ages)
  v.renderFrame(1 / 60)
  const after = readParticles(gl, v, n)
  let right = 0
  for (let i = 0; i < n; i++) if (after.data[4 * i]! > 0) right++
  expect(right / n).toBeGreaterThan(0.6)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('globe spawns reach the visible limb even when the coarse table misses it', async () => {
  const gl = createContext()
  const n = 4096
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ adaptiveDensity: true, densityHeatmap: true }),
    createColormap()
  )
  // Perspective sphere, camera at z=3. The projected limb has radius 1.
  const scale = Math.sqrt(8)
  const matrix = [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 0, -1, 0, 0, 0, 3]
  const shaderData = {
    variantName: 'test-globe',
    define: '#define GLOBE',
    vertexShaderPrelude: `const float PI=3.141592653589793;
    uniform mat4 u_projection_matrix;
    vec4 projectTile(vec2 p){
      float a=(p.x-0.5)*2.0*PI;
      float b=atan(sinh((0.5-p.y)*2.0*PI));
      return u_projection_matrix*vec4(sin(a)*cos(b),sin(b),cos(a)*cos(b),1.0);
    }
    vec4 projectTile(vec2 p,vec2 raw){return projectTile(p);}`
  }
  await v.prepare(shaderData)
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  const table = worldSpawnTable(4)
  table.data.fill(0)
  v.setView({
    ...worldView(5000),
    shaderData,
    spawnTable: table,
    projectionData: {
      ...worldProjection,
      mainMatrix: matrix,
      projectionTransition: 1,
      clippingPlane: [0, 0, 1, -1 / 3]
    }
  })
  v.start()
  v.renderFrame(1 / 60)
  const { data } = readParticles(gl, v, n)
  const sectors = Array<number>(8).fill(0)
  for (let i = 0; i < n; i++) {
    if (data[4 * i + 2] === 0) continue
    const lon = data[4 * i]!,
      lat = data[4 * i + 1]!
    const z = Math.cos(lon) * Math.cos(lat)
    expect(z).toBeGreaterThan(1 / 3 - 0.001)
    const radius = (scale * Math.sqrt(1 - z * z)) / (3 - z)
    if (radius > 0.95) {
      const angle = Math.atan2(Math.sin(lat), Math.sin(lon) * Math.cos(lat))
      const sector = Math.floor(((angle + Math.PI) * 4) / Math.PI) % 8
      sectors[sector] = sectors[sector]! + 1
    }
  }
  expect(Math.min(...sectors)).toBeGreaterThan(15)

  // A new cohort should include hidden incoming particles, all within 5°
  // of the limb. Put one just behind the western horizon and track it.
  await v.updateOptions({ horizonBuffer: true, adaptiveDensity: false })
  const ages = new Float32Array(n).fill(10)
  const west = -Math.acos(1 / 3)
  data.set([west - 0.001, 0, 1, 0], 0)
  ages[0] = 0.5
  writeParticles(v, data, ages)
  v.renderFrame(1 / 60)
  const cohort = readParticles(gl, v, n)
  expect(cohort.data[0]!).toBeGreaterThan(west)
  expect(cohort.ages[0]).toBeCloseTo(0.5 + 1 / 60)
  let hidden = 0
  for (let i = 1; i < n; i++) {
    const lon = cohort.data[4 * i]!
    const lat = cohort.data[4 * i + 1]!
    const depth = Math.acos(Math.cos(lon) * Math.cos(lat)) + west
    if (depth < 0.0001) continue
    expect(depth).toBeLessThan((5 * Math.PI) / 180 + 0.0001)
    expect(lon).toBeLessThan(0)
    hidden++
  }
  expect(hidden).toBeGreaterThan(5)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('regional exits enter the wet upstream strip with their existing ages and labelled edges', async () => {
  const gl = createContext()
  const n = 128
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ inflowSeeding: true, boundaryOverlay: true, maxAge: 5 }),
    createColormap()
  )
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 18,
    ny: 10,
    x0: -85,
    y0: 40.5,
    dx: 10,
    dy: -9
  }
  const u = new Float32Array(180).fill(10)
  // The northern half of the western edge is missing.
  for (let i = 0; i < 5; i++) u[i * 18] = NaN
  v.setVelocityField(
    RegularVelocityChunk.fromComponents(grid, u, new Float32Array(180)),
    true
  )
  v.setView(worldView(5000))
  v.start()
  const data = new Float32Array(4 * n)
  for (let i = 0; i < n; i++) data.set([Math.PI / 2 - 0.00001, 0, 1, 0], 4 * i)
  writeParticles(v, data, new Float32Array(n).fill(1))
  propagate(v, 0.02, 1)
  const after = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) {
    expect(after.data[4 * i]!).toBeGreaterThanOrEqual(-Math.PI / 2 - 1e-6)
    expect(after.data[4 * i]!).toBeLessThan(-Math.PI / 2 + 0.003)
    expect(after.data[4 * i + 1]!).toBeLessThan(0)
    expect(after.data[4 * i + 2]!).toBeGreaterThan(0)
    expect(after.ages[i]).toBeCloseTo(1.02)
  }
  v.renderFrame(1 / 60)
  const rgb = (x: number, y: number) => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return Array.from(pixel.slice(0, 3))
  }
  expect(rgb(65, 115)).toEqual([0, 224, 89])
  expect(rgb(190, 115)).toEqual([255, 31, 31])
  expect(rgb(65, 141)).toEqual([140, 140, 140])
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('inflow seeding leaves a wrapping grid continuous at the antimeridian', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    1,
    createOptions({ inflowSeeding: true, boundaryOverlay: true }),
    createColormap()
  )
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()
  writeParticles(
    v,
    new Float32Array([Math.PI - 0.0001, 0, 1, 0]),
    new Float32Array([0.5])
  )
  propagate(v, 0.02, 1)
  const { data, ages } = readParticles(gl, v, 1)
  expect(data[0]).toBeCloseTo(
    -Math.PI - 0.0001 + (0.02 * 5000 * HEIGHT) / 2 / EARTH_RADIUS,
    5
  )
  expect(data[1]).toBeCloseTo(0)
  expect(ages[0]).toBeCloseTo(0.52)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('regional coverage refines the density grid and suppresses a crowded inlet', async () => {
  const gl = createContext()
  const n = 1920
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ adaptiveDensity: true, inflowSeeding: true, maxAge: 5 }),
    createColormap()
  )
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 18,
    ny: 10,
    x0: -85,
    y0: 40.5,
    dx: 10,
    dy: -9
  }
  v.setVelocityField(
    RegularVelocityChunk.fromComponents(
      grid,
      new Float32Array(180).fill(10),
      new Float32Array(180)
    ),
    true
  )
  v.setView(worldView(5000))
  v.start()
  const particles = new Float32Array(4 * n)
  const ages = new Float32Array(n).fill(1)
  const density = (v as unknown as { density: { width: number } }).density
  // Keep the entire west edge crowded while the asynchronous area sum arrives.
  for (let i = 0; i < n; i++)
    particles.set(
      [-Math.PI / 2 + 0.001, ((i / n - 0.5) * Math.PI) / 2, 1, 0],
      4 * i
    )
  // Limit the time, not the frames: without a GPU, it can take many of them.
  const deadline = performance.now() + 30_000
  for (let frame = 0; performance.now() < deadline; frame++) {
    writeParticles(v, particles, ages)
    v.renderFrame(0.04)
    // Drain queued shader compilation on software WebGL before polling.
    if (frame === 0) readParticles(gl, v, n)
    if (density.width > 8) break
    await new Promise(resolve => requestAnimationFrame(resolve))
  }
  // 50% of world width by ~28% of world Mercator height.
  expect(density.width).toBeGreaterThanOrEqual(19)
  expect(density.width).toBeLessThanOrEqual(24)
  for (let i = 0; i < n; i++) particles[4 * i] = Math.PI / 2 - 0.00001
  writeParticles(v, particles, ages)
  propagate(v, 0.02, 1)
  const { data } = readParticles(gl, v, n)
  let strip = 0
  for (let i = 0; i < n; i++) if (data[4 * i]! < -Math.PI / 2 + 0.004) strip++
  expect(strip / n).toBeLessThan(0.2)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('viewport exits seed upstream only where velocity data extends past the screen', async () => {
  const gl = createContext()
  const n = 128
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ viewportBuffer: true, inflowSeeding: true }),
    createColormap()
  )
  // Crop the projected world to longitudes -90..90 degrees.
  const matrix = [...worldMatrix]
  matrix[0] = 4
  matrix[12] = -2
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView({
    ...worldView(5000),
    spawnTable: worldSpawnTable(32, 0.25, 0.75),
    projectionData: { ...worldProjection, mainMatrix: matrix }
  })
  v.start()
  const data = new Float32Array(4 * n)
  const ages = new Float32Array(n).fill(0.5)
  for (let i = 0; i < n; i++) data.set([Math.PI / 2 - 0.00001, 0, 1, 0], 4 * i)
  writeParticles(v, data, ages)
  propagate(v, 0.02, 1)
  const hidden = readParticles(gl, v, n)
  propagate(v, 0.02, 10)
  const entered = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) {
    expect(hidden.data[4 * i]!).toBeLessThan(-Math.PI / 2)
    expect(hidden.data[4 * i]!).toBeGreaterThan(-Math.PI * 0.551)
    expect(entered.data[4 * i]!).toBeGreaterThan(-Math.PI / 2)
    expect(entered.ages[i]).toBeCloseTo(0.72)
  }
  // With the data and screen edges coincident, use ordinary box injection.
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 18,
    ny: 10,
    x0: -85,
    y0: 40.5,
    dx: 10,
    dy: -9
  }
  v.setVelocityField(
    RegularVelocityChunk.fromComponents(
      grid,
      new Float32Array(180).fill(10),
      new Float32Array(180)
    ),
    true
  )
  writeParticles(v, data, ages)
  propagate(v, 0.02, 1)
  const inside = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) {
    expect(inside.data[4 * i]!).toBeGreaterThanOrEqual(-Math.PI / 2 - 1e-6)
    expect(inside.data[4 * i]!).toBeLessThan(-Math.PI / 2 + 0.003)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

function regionalOverlayField(): RegularVelocityChunk {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 10,
    ny: 10,
    x0: -45,
    y0: 40.5,
    dx: 10,
    dy: -9
  }
  return RegularVelocityChunk.fromComponents(
    grid,
    new Float32Array(100).fill(10),
    new Float32Array(100)
  )
}

test('regional boundary overlay labels west edge as inflow even when west rounds down in float32', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    16,
    createOptions({ boundaryOverlay: true }),
    createColormap()
  )
  // west = -50 deg -> Mercator x = 130/360 = 0.361111104... (rounds down in f32).
  v.setVelocityField(regionalOverlayField(), true)
  v.setView(worldView(5000))
  v.start()
  v.renderFrame(1 / 60)
  const rgb = (x: number, y: number) => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return Array.from(pixel.slice(0, 3))
  }
  // West edge (-50 deg -> x ≈ 92.44) must be green inflow, never misclassified as east red.
  expect(rgb(93, 128)).toEqual([0, 224, 89])
  expect(rgb(162, 128)).toEqual([255, 31, 31])
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('geographic inflow fallback resets particle age when no valid inlet exists', async () => {
  const gl = createContext()
  const n = 64
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ inflowSeeding: true, maxAge: 5 }),
    createColormap()
  )
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 10,
    ny: 10,
    x0: -45,
    y0: 40.5,
    dx: 10,
    dy: -9
  }
  // Outflow on both west (u < 0) and east (u > 0), zero meridional flow.
  const u = new Float32Array(100)
  for (let row = 0; row < 10; row++) {
    for (let col = 0; col < 10; col++) {
      u[row * 10 + col] = col < 5 ? -10 : 10
    }
  }
  v.setVelocityField(
    RegularVelocityChunk.fromComponents(grid, u, new Float32Array(100)),
    true
  )
  v.setView(worldView(5000))
  v.start()
  const data = new Float32Array(4 * n)
  const eastRad = (50 * Math.PI) / 180
  for (let i = 0; i < n; i++) data.set([eastRad - 0.00001, 0, 1, 0], 4 * i)
  writeParticles(v, data, new Float32Array(n).fill(1))
  propagate(v, 0.02, 1)
  const after = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) {
    expect(after.ages[i]).toBe(0)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('updateOptions works before initialise and zero viewport is guarded with density enabled', async () => {
  const gl = createContext()
  const v = new GeographicStreamlineVisualiser(
    gl,
    WIDTH,
    HEIGHT,
    64,
    createOptions({ adaptiveDensity: true, densityHeatmap: true })
  )
  await expect(v.updateOptions({ particleSize: 6 })).resolves.toBeUndefined()
  await v.initialise(createColormap())
  await v.prepare(mercatorShaderData)
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()
  const density = (
    v as unknown as {
      density: {
        width: number
        height: number
        update: (...args: unknown[]) => void
        overlay: (w: number, h: number) => void
      }
    }
  ).density
  density.update(
    1 / 60,
    0,
    0,
    64,
    null,
    null,
    () => {},
    () => {}
  )
  density.overlay(0, 0)
  expect(Number.isNaN(density.width)).toBe(false)
  expect(Number.isNaN(density.height)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('EPSG:3857 south-to-north grid supports inflow seeding and boundary overlay', async () => {
  const gl = createContext()
  const n = 128
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ inflowSeeding: true, boundaryOverlay: true, maxAge: 5 }),
    createColormap()
  )
  // Mercator box spanning [-half, +half] in x and y, rows running south to north (dy > 0).
  const half = 5_000_000
  const nx = 10
  const ny = 10
  const dx = (2 * half) / nx
  const dy = (2 * half) / ny
  const grid: RegularGrid = {
    crs: 'EPSG:3857',
    nx,
    ny,
    x0: -half + dx / 2,
    y0: -half + dy / 2,
    dx,
    dy
  }
  // Pure northward flow -> south edge is inflow (green), north edge is outflow (red).
  v.setVelocityField(
    RegularVelocityChunk.fromComponents(
      grid,
      new Float32Array(nx * ny),
      new Float32Array(nx * ny).fill(10)
    ),
    true
  )
  v.setView(worldView(5000))
  v.start()
  const northLat = Math.atan(Math.sinh(half / EARTH_RADIUS))
  const southLat = -northLat
  const data = new Float32Array(4 * n)
  for (let i = 0; i < n; i++) data.set([0, northLat - 0.00001, 0, 1], 4 * i)
  writeParticles(v, data, new Float32Array(n).fill(1))
  propagate(v, 0.02, 1)
  const after = readParticles(gl, v, n)
  for (let i = 0; i < n; i++) {
    expect(after.data[4 * i + 1]!).toBeGreaterThanOrEqual(southLat - 1e-4)
    expect(after.data[4 * i + 1]!).toBeLessThan(southLat + 0.01)
    expect(after.ages[i]).toBeCloseTo(1.02)
  }
  v.renderFrame(1 / 60)
  const rgb = (x: number, y: number) => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return Array.from(pixel.slice(0, 3))
  }
  // In WebGL readPixels (y=0 bottom), half=5e6 m corresponds to ~31.9 px from centre (128).
  expect(rgb(128, 97)).toEqual([0, 224, 89])
  expect(rgb(128, 159)).toEqual([255, 31, 31])
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('horizon buffer thins outgoing trajectories approaching the globe limb', async () => {
  const gl = createContext()
  const n = 512
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ horizonBuffer: true, maxAge: 5 }),
    createColormap()
  )
  const scale = Math.sqrt(8)
  const matrix = [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, 0, -1, 0, 0, 0, 3]
  const shaderData = {
    variantName: 'test-globe-thin',
    define: '#define GLOBE',
    vertexShaderPrelude: `const float PI=3.141592653589793;
    uniform mat4 u_projection_matrix;
    vec4 projectTile(vec2 p){
      float a=(p.x-0.5)*2.0*PI;
      float b=atan(sinh((0.5-p.y)*2.0*PI));
      return u_projection_matrix*vec4(sin(a)*cos(b),sin(b),cos(a)*cos(b),1.0);
    }
    vec4 projectTile(vec2 p,vec2 raw){return projectTile(p);}`
  }
  await v.prepare(shaderData)
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView({
    ...worldView(5000),
    shaderData,
    projectionData: {
      ...worldProjection,
      mainMatrix: matrix,
      projectionTransition: 1,
      clippingPlane: [0, 0, 1, -1 / 3]
    }
  })
  v.start()
  // Place particles just inside the eastern outgoing limb moving eastward toward the horizon.
  const eastLimb = Math.acos(1 / 3)
  const data = new Float32Array(4 * n)
  for (let i = 0; i < n; i++) {
    data.set([eastLimb - 0.008, 0, 1, 0], 4 * i)
  }
  writeParticles(v, data, new Float32Array(n).fill(1))
  propagate(v, 0.05, 1)
  const after = readParticles(gl, v, n)
  let thinned = 0
  for (let i = 0; i < n; i++) {
    if (after.ages[i] === 0) thinned++
  }
  // Outgoing trajectories approaching the limb should be partially thinned/respawned.
  expect(thinned).toBeGreaterThan(20)
  expect(thinned).toBeLessThan(n)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('renders the final particle directly from a non-square particle count', async () => {
  const gl = createContext()
  const numParticles = 6

  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions({ particleSize: 16, growthRate: 100 }),
    createColormap()
  )
  visualiser.setView(worldView(5000))

  const data = createParticleData(numParticles, i =>
    i === numParticles - 1 ? [-Math.PI / 2, 0, 1, 0] : [0, 0, 0, 0]
  )
  const ages = new Float32Array(numParticles).fill(1)
  writeParticles(visualiser, data, ages)

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)
  if (!programs) throw new Error('Programs are not ready.')

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, WIDTH, HEIGHT)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  const draw = vi.spyOn(gl, 'drawArraysInstanced')
  const upload = vi.spyOn(gl, 'texSubImage2D')
  internals.drawParticles(programs, false)
  expect(draw).toHaveBeenCalledWith(gl.TRIANGLE_STRIP, 0, 4, numParticles)

  expect(upload).not.toHaveBeenCalled()
  const pixels = new Uint8Array(WIDTH * HEIGHT * 4)
  gl.readPixels(0, 0, WIDTH, HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  const alphaAt = (x: number, y: number) => pixels[(y * WIDTH + x) * 4 + 3]!

  expect(alphaAt(WIDTH / 4, HEIGHT / 2)).toBeGreaterThan(0)
  expect(alphaAt((3 * WIDTH) / 4, HEIGHT / 2)).toBe(0)
  let rightHalfMaxAlpha = 0
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = WIDTH / 2; x < WIDTH; x++) {
      rightHalfMaxAlpha = Math.max(rightHalfMaxAlpha, alphaAt(x, y))
    }
  }
  expect(rightHalfMaxAlpha).toBe(0)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('perimeter tree weights geographic inflow proportionally across sides and captures narrow inlets', async () => {
  const gl = createContext()
  const n = 512
  const v = await createVisualiser(
    gl,
    n,
    createOptions({ inflowSeeding: true, maxAge: 5 }),
    createColormap(20)
  )
  // 32x32 regional grid spanning [-32, +32] deg in lon and lat.
  const nx = 32
  const ny = 32
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx,
    ny,
    x0: -31,
    y0: 31,
    dx: 2,
    dy: -2
  }
  const u = new Float32Array(nx * ny).fill(10)
  const vy = new Float32Array(nx * ny)
  // West edge (col 0): dry except a narrow 1-cell inlet at row 16 (lat -2..0 deg) with fast flow u = 40.
  for (let row = 0; row < ny; row++) {
    u[row * nx] = row === 16 ? 40 : NaN
    vy[row * nx] = 0
  }
  u[16 * nx + 1] = 40
  // South edge (row 31): dry except an 8-cell inlet at cols 12..19 (lon -8..+8 deg) with slower flow v = 5.
  for (let col = 0; col < nx; col++) {
    if (col >= 12 && col < 20) {
      u[(ny - 1) * nx + col] = 0
      vy[(ny - 1) * nx + col] = 5
      u[(ny - 2) * nx + col] = 0
      vy[(ny - 2) * nx + col] = 5
    } else {
      u[(ny - 1) * nx + col] = NaN
      vy[(ny - 1) * nx + col] = NaN
    }
  }
  v.setVelocityField(RegularVelocityChunk.fromComponents(grid, u, vy), true)
  const view = worldView(5000)
  v.setView(view)
  v.start()

  const perimeterTree = (
    v as unknown as {
      perimeterTree: { updateRow: (row: number, fn: () => void) => void }
    }
  ).perimeterTree
  const updateSpy = vi.spyOn(perimeterTree, 'updateRow')

  // Exit all particles across the east edge.
  const eastRad = (32 * Math.PI) / 180
  const westRad = -eastRad
  const southRad = -eastRad
  const data = new Float32Array(4 * n)
  for (let i = 0; i < n; i++) {
    data.set([eastRad - 1e-5, 0, 1, 0], 4 * i)
  }
  writeParticles(v, data, new Float32Array(n).fill(1))
  propagate(v, 0.02, 1)

  const after = readParticles(gl, v, n)
  let westInlet = 0
  let southInlet = 0
  for (let i = 0; i < n; i++) {
    const lon = after.data[4 * i]!
    const lat = after.data[4 * i + 1]!
    expect(after.ages[i]).toBeCloseTo(1.02)
    if (
      lon >= westRad - 1e-5 &&
      lon < westRad + 0.01 &&
      lat >= (-2 * Math.PI) / 180 - 1e-4 &&
      lat <= 1e-4
    ) {
      westInlet++
    } else if (
      lat >= southRad - 1e-5 &&
      lat < southRad + 0.01 &&
      lon >= (-8 * Math.PI) / 180 - 1e-4 &&
      lon <= (8 * Math.PI) / 180 + 1e-4
    ) {
      southInlet++
    }
  }
  expect(westInlet + southInlet).toBe(n)
  // Integrated flux ratio is ~46% west (narrow, fast) vs ~54% south (broad, slow).
  expect(westInlet / n).toBeGreaterThan(0.3)
  expect(westInlet / n).toBeLessThan(0.65)
  expect(southInlet / n).toBeGreaterThan(0.35)
  expect(southInlet / n).toBeLessThan(0.7)

  // Stationary frames must reuse the cached perimeter tree without rebuilding.
  expect(updateSpy).toHaveBeenCalledTimes(1)
  v.setView(view)
  v.renderFrame(1 / 60)
  v.setView(view)
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(1)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('geographic visualiser cleans up all WebGL objects including perimeter tree on destruct', async () => {
  const gl = createContext()
  const textures: WebGLTexture[] = []
  const framebuffers: WebGLFramebuffer[] = []
  const vaos: WebGLVertexArrayObject[] = []
  const programs: WebGLProgram[] = []
  const origTex = gl.createTexture.bind(gl)
  const origFbo = gl.createFramebuffer.bind(gl)
  const origVao = gl.createVertexArray.bind(gl)
  const origProg = gl.createProgram.bind(gl)
  vi.spyOn(gl, 'createTexture').mockImplementation(() => {
    const t = origTex()
    if (t) textures.push(t)
    return t
  })
  vi.spyOn(gl, 'createFramebuffer').mockImplementation(() => {
    const f = origFbo()
    if (f) framebuffers.push(f)
    return f
  })
  vi.spyOn(gl, 'createVertexArray').mockImplementation(() => {
    const vao = origVao()
    if (vao) vaos.push(vao)
    return vao
  })
  vi.spyOn(gl, 'createProgram').mockImplementation(() => {
    const p = origProg()
    if (p) programs.push(p)
    return p
  })

  const v = await createVisualiser(
    gl,
    64,
    createOptions({ inflowSeeding: true, viewportBuffer: true }),
    createColormap()
  )
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()
  v.renderFrame(1 / 60)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  v.destruct()
  for (const t of textures) expect(gl.isTexture(t)).toBe(false)
  for (const f of framebuffers) expect(gl.isFramebuffer(f)).toBe(false)
  for (const vao of vaos) expect(gl.isVertexArray(vao)).toBe(false)
  for (const p of programs) expect(gl.isProgram(p)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('viewportBuffer perimeter tree row caches stationary frames and invalidates on view, field, size, colormap, and density updates', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    64,
    createOptions({ viewportBuffer: true, adaptiveDensity: false }),
    createColormap(20)
  )
  const field = globalField(() => [10, 0])
  v.setVelocityField(field, true)
  const matrix = [...worldMatrix]
  matrix[0] = 4
  matrix[12] = -2
  const view: GeographicView = {
    ...worldView(5000),
    spawnTable: worldSpawnTable(16, 0.25, 0.75),
    projectionData: { ...worldProjection, mainMatrix: matrix }
  }
  v.setView(view)
  v.start()

  const perimeterTree = (
    v as unknown as {
      perimeterTree: { updateRow: (row: number, fn: () => void) => void }
    }
  ).perimeterTree
  const updateSpy = vi.spyOn(perimeterTree, 'updateRow')

  // Initial render builds row 1 once; subsequent stationary frames reuse it.
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(1)
  expect(updateSpy).toHaveBeenLastCalledWith(1, expect.any(Function))
  v.setView(view)
  v.renderFrame(1 / 60)
  v.setView(view)
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(1)

  // Camera move invalidates row 1.
  v.setView({ ...view, cameraChanged: true })
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(2)
  v.setView(view)
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(2)

  // In-place velocity field update (doResetParticles = false) invalidates row 1.
  v.setVelocityField(field, false)
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(3)

  // Resize invalidates row 1.
  v.setDimensions(WIDTH - 16, HEIGHT - 16)
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(4)

  // Colormap / speed curve change invalidates row 1.
  v.setColorMap(createColormap(40))
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(5)

  // Enabling adaptiveDensity and updating the density grid invalidates row 1.
  await v.updateOptions({ adaptiveDensity: true })
  // First frame rebuilds row 1 for option change and runs initial density update
  // at end of frame, marking row 1 stale for the next frame.
  v.renderFrame(0.05)
  expect(updateSpy).toHaveBeenCalledTimes(6)
  // Next frame rebuilds row 1 to incorporate the fresh density texture; a small
  // dt (< 1/30 s) skips density update so the following frame stays cached.
  v.renderFrame(0.01)
  expect(updateSpy).toHaveBeenCalledTimes(7)
  v.renderFrame(0.01)
  expect(updateSpy).toHaveBeenCalledTimes(7)
  // Advancing past the 30 Hz density cadence updates density and marks row 1 stale.
  v.renderFrame(0.04)
  expect(updateSpy).toHaveBeenCalledTimes(7)
  v.renderFrame(0.01)
  expect(updateSpy).toHaveBeenCalledTimes(8)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('geographic visualiser compiles DensityGrid and count shader lazily when density features are disabled', async () => {
  const gl = createContext()
  const resources = trackResources(gl)
  const { programs, shaders } = resources

  const v = await createVisualiser(
    gl,
    64,
    createOptions({ adaptiveDensity: false, densityHeatmap: false }),
    createColormap()
  )
  const internals = v as unknown as {
    density: unknown
    programs: { peek(name: string): GeographicPrograms | null }
  }
  expect(internals.density).toBeNull()
  expect(internals.programs.peek('mercator')?.count).toBeNull()
  const programsBeforeDensity = programs.length

  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()
  v.renderFrame(1 / 60)
  expect(internals.density).toBeNull()
  expect(internals.programs.peek('mercator')?.count).toBeNull()
  expect(programs.length).toBe(programsBeforeDensity)

  // Toggling density on compiles DensityGrid (4 programs) + count (1 program).
  await Promise.all([
    v.updateOptions({ adaptiveDensity: true }),
    v.updateOptions({ densityHeatmap: true })
  ])
  expect(internals.density).not.toBeNull()
  expect(internals.programs.peek('mercator')?.count).not.toBeNull()
  expect(programs.length).toBe(programsBeforeDensity + 5)

  v.renderFrame(1 / 60)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  for (const s of shaders) expect(gl.isShader(s)).toBe(false)

  v.destruct()
  resources.expectDeleted()
  expect(gl.getError()).toBe(gl.NO_ERROR)

  // Initializing with density enabled compiles DensityGrid and count eagerly.
  const eager = await createVisualiser(
    gl,
    64,
    createOptions({ adaptiveDensity: true }),
    createColormap()
  )
  const eagerInternals = eager as unknown as {
    density: unknown
    programs: { peek(name: string): GeographicPrograms | null }
  }
  expect(eagerInternals.density).not.toBeNull()
  expect(eagerInternals.programs.peek('mercator')?.count).not.toBeNull()
  eager.destruct()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('geographic visualiser defers density rebuilds during camera motion and rebuilds once settled', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    256,
    createOptions({ adaptiveDensity: true, densityHeatmap: true }),
    createColormap()
  )
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  const baseView = worldView(5000)
  v.setView(baseView)
  v.start()

  const density = (
    v as unknown as {
      density: {
        texture: WebGLTexture | undefined
        update: (...args: unknown[]) => boolean
      }
    }
  ).density
  const updateSpy = vi.spyOn(density, 'update')
  const fenceSpy = vi.spyOn(gl, 'fenceSync')

  // Settled initial frame builds the density grid immediately.
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(1)
  expect(density.texture).toBeDefined()
  const fencesAfterFirstBuild = fenceSpy.mock.calls.length
  expect(fencesAfterFirstBuild).toBe(1)

  // Continuous camera motion defers density rebuilds and avoids PBO fence churn.
  for (let i = 0; i < 5; i++) {
    v.setView({ ...baseView, cameraChanged: true })
    v.renderFrame(1 / 60)
    expect(density.texture).toBeUndefined()
  }
  expect(updateSpy).toHaveBeenCalledTimes(1)
  expect(fenceSpy).toHaveBeenCalledTimes(fencesAfterFirstBuild)

  // First settled frame immediately rebuilds the density grid.
  v.setView({ ...baseView, cameraChanged: false })
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(2)
  expect(density.texture).toBeDefined()
  expect(fenceSpy).toHaveBeenCalledTimes(fencesAfterFirstBuild + 1)

  // Calling setView({ cameraChanged: true }) once followed by repeated
  // renderFrame calls only defers the moving frame and rebuilds on the next.
  v.setView({ ...baseView, cameraChanged: true })
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(2)
  expect(density.texture).toBeUndefined()
  v.renderFrame(1 / 60)
  expect(updateSpy).toHaveBeenCalledTimes(3)
  expect(density.texture).toBeDefined()

  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('geographic visualiser compiles count shader across pre-cached and new projection variants when density is enabled', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    128,
    createOptions({ adaptiveDensity: false }),
    createColormap()
  )
  const globeVariant = (variantName: string): ProjectionShaderData => ({
    ...mercatorShaderData,
    variantName
  })
  const globePrepared = globeVariant('globe-prepared')
  const globeLazy = globeVariant('globe-lazy')
  const globeFresh = globeVariant('globe-fresh')

  // Pre-cache two globe variants while density is disabled (count must remain null).
  await v.prepare(globePrepared)
  await v.prepare(globeLazy)
  const internals = v as unknown as {
    density: { texture: WebGLTexture | undefined } | null
    programs: { peek(name: string): GeographicPrograms | null }
  }
  expect(internals.programs.peek('mercator')?.count).toBeNull()
  expect(internals.programs.peek('globe-prepared')?.count).toBeNull()
  expect(internals.programs.peek('globe-lazy')?.count).toBeNull()

  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  const baseView = worldView(5000)
  v.setView(baseView)
  v.start()

  // Enabling adaptiveDensity compiles count for the active variant ('mercator'),
  // leaving inactive pre-cached variants uncompiled until needed.
  await v.updateOptions({ adaptiveDensity: true })
  expect(internals.density).not.toBeNull()
  expect(internals.programs.peek('mercator')?.count).not.toBeNull()
  expect(internals.programs.peek('globe-prepared')?.count).toBeNull()
  expect(internals.programs.peek('globe-lazy')?.count).toBeNull()

  // Calling prepare() on an already-cached variant while density is enabled must
  // compile its missing count program so the first frame uses it immediately.
  await v.prepare(globePrepared)
  expect(internals.programs.peek('globe-prepared')?.count).not.toBeNull()
  v.setView({ ...baseView, shaderData: globePrepared })
  v.renderFrame(1 / 60)
  expect(internals.density?.texture).toBeDefined()

  // Switching directly to a pre-cached variant without prepare() lazily triggers
  // count compilation via getCount() and works cleanly once linked.
  v.setView({ ...baseView, shaderData: globeLazy })
  v.renderFrame(1 / 60)
  await internals.programs.peek('globe-lazy')?.ensureCount()
  expect(internals.programs.peek('globe-lazy')?.count).not.toBeNull()
  v.renderFrame(1 / 60)
  expect(internals.density?.texture).toBeDefined()

  // Switching to a brand-new variant while density is enabled compiles count
  // eagerly alongside the other projection programs.
  await v.prepare(globeFresh)
  expect(internals.programs.peek('globe-fresh')?.count).not.toBeNull()
  v.setView({ ...baseView, shaderData: globeFresh })
  v.renderFrame(1 / 60)
  expect(internals.density?.texture).toBeDefined()

  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('geographic visualiser destructs in-flight lazy DensityGrid and count shader immediately without unhandled rejection', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    64,
    createOptions({ adaptiveDensity: false, densityHeatmap: false }),
    createColormap()
  )
  v.setVelocityField(
    globalField(() => [10, 0]),
    true
  )
  v.setView(worldView(5000))
  v.start()

  await expectPendingDensityCleanup(gl, v)
})

test('takes the same number of substeps at DPR 1 and 2 for the same CSS size', async () => {
  const gl = createContext()
  // One clip unit (128 pixels) per second is 8 pixels per 1/16 s frame.
  const visualiser = await createFrameTimingVisualiser(gl, 16, {
    maxAge: 10,
    maxDisplacement: 1 / 8, // Segments of 1 pixel.
    speedFactor: 0.1
  })
  const internals = visualiser as unknown as VisualiserInternals
  const propagate = vi.spyOn(internals, 'propagate')
  const substeps = () => {
    propagate.mockClear()
    visualiser.renderFrame(1 / 16)
    return propagate.mock.calls.length
  }
  try {
    vi.stubGlobal('devicePixelRatio', 1)
    visualiser.setDimensions(WIDTH, HEIGHT)
    expect(substeps()).toBe(8)
    // Only the ratio changes: half as many CSS pixels per second.
    vi.stubGlobal('devicePixelRatio', 2)
    visualiser.setDimensions(WIDTH, HEIGHT)
    expect(substeps()).toBe(4)
    visualiser.setDimensions(2 * WIDTH, 2 * HEIGHT)
    expect(substeps()).toBe(8)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    vi.unstubAllGlobals()
    visualiser.destruct()
  }
})

test("trailResolutionScale 'auto' follows the device pixel ratio and particle size", async () => {
  const gl = createContext()
  try {
    vi.stubGlobal('devicePixelRatio', 1)
    const visualiser = await createFrameTimingVisualiser(gl, 16, {
      particleSize: 4,
      trailResolutionScale: 'auto'
    })
    const internals = visualiser as unknown as VisualiserInternals
    expect(internals.trail).toEqual({ width: WIDTH, height: HEIGHT })

    vi.stubGlobal('devicePixelRatio', 2)
    visualiser.setDimensions(WIDTH, HEIGHT)
    expect(internals.trail).toEqual({ width: WIDTH / 2, height: HEIGHT / 2 })

    // The same texture size keeps the trails.
    const texture = internals.trailTexture
    visualiser.setDimensions(WIDTH, HEIGHT)
    await visualiser.updateOptions({ trailResolutionScale: 0.5 })
    await visualiser.updateOptions({ trailResolutionScale: 'auto' })
    await visualiser.updateOptions({ particleSize: 8 })
    expect(internals.trailTexture).toBe(texture)
    expect(gl.isTexture(texture)).toBe(true)

    await visualiser.updateOptions({ particleSize: 2 })
    expect(internals.trail).toEqual({ width: WIDTH, height: HEIGHT })
    expect(gl.isTexture(texture)).toBe(false)
    visualiser.renderFrame(1 / 60)
    expect(gl.getError()).toBe(gl.NO_ERROR)
    visualiser.destruct()
  } finally {
    vi.unstubAllGlobals()
  }
})

test("the geographic layer applies trailResolutionScale 'auto' when only the device pixel ratio changes", async () => {
  const gl = createContext()
  const map = {
    getCanvas: () => ({ clientWidth: WIDTH, clientHeight: HEIGHT }),
    on: vi.fn(),
    off: vi.fn(),
    unproject: ([x, y]: [number, number]) => ({
      lng: (x / WIDTH - 0.5) * 360,
      lat: (0.5 - y / HEIGHT) * 170,
      distanceTo: () => 1000
    }),
    project: () => ({ x: 0, y: 0 }),
    triggerRepaint: vi.fn()
  } as unknown as MapLibreMap
  const args = {
    shaderData: mercatorShaderData,
    defaultProjectionData: worldProjection
  } as unknown as CustomRenderMethodInput
  const layer = new GeographicStreamlineLayer('test-auto', {
    numParticles: 16,
    colormap: createColormap(),
    visualiserOptions: createOptions({ particleSize: 4 }),
    spawnTableSize: 8
  })
  try {
    vi.stubGlobal('devicePixelRatio', 1)
    layer.setVelocityField(globalField(() => [5, 0], 10))
    layer.onAdd(map, gl)
    await layer.waitForInitialisation()
    await layer.setVisualiserOptions({ trailResolutionScale: 'auto' })
    const internals = layer.visualiser as unknown as VisualiserInternals
    layer.render(gl, args)
    expect(internals.trail).toEqual({ width: WIDTH, height: HEIGHT })
    vi.stubGlobal('devicePixelRatio', 2)
    layer.render(gl, args)
    expect(internals.trail).toEqual({ width: WIDTH / 2, height: HEIGHT / 2 })
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    vi.unstubAllGlobals()
    layer.onRemove()
  }
})

test('particles follow a curvilinear field nested in a regular one', async () => {
  const gl = createContext()
  gl.getExtension('EXT_color_buffer_float')
  const numParticles = 2000

  // The inner field blows north over 0..120° E, 0..60° N;
  // the outer field blows east everywhere.
  const nx = 61
  const ny = 31
  const lon = new Float32Array(nx * ny)
  const lat = new Float32Array(nx * ny)
  for (let row = 0; row < ny; row++) {
    for (let column = 0; column < nx; column++) {
      lon[row * nx + column] = column * 2
      lat[row * nx + column] = row * 2
    }
  }
  const grid = new CurvilinearGrid(nx, ny, lon, lat, { lookupSize: 256 })
  const inner = new CurvilinearVelocityField(
    grid,
    new Float32Array(nx * ny).fill(0),
    new Float32Array(nx * ny).fill(10)
  )
  const outer = globalField(() => [10, 0])
  const field = new NestedVelocityField([inner, outer])

  const visualiser = await createVisualiser(
    gl,
    numParticles,
    createOptions(),
    createColormap()
  )
  visualiser.setVelocityField(field, true)
  // Nested fields have shaders of their own.
  await visualiser.prepare(mercatorShaderData)
  visualiser.setView(worldView(1000))
  visualiser.start()
  // Draws the lookup texture, and exercises every pass.
  visualiser.renderFrame(0.01)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  const internals = visualiser as unknown as VisualiserInternals
  const programs = internals.programs.get(mercatorShaderData)
  expect(programs).not.toBeNull()
  internals.propagate(programs!, 0.01)

  const { data } = readParticles(gl, visualiser, numParticles)
  let numInner = 0
  let numOuter = 0
  for (let i = 0; i < numParticles; i++) {
    const lonDegrees = (data[4 * i]! * 180) / Math.PI
    const latDegrees = (data[4 * i + 1]! * 180) / Math.PI
    const east = data[4 * i + 2]!
    const north = data[4 * i + 3]!
    if (east === 0 && north === 0) continue
    // Stay clear of the boundary, where a particle has just crossed it.
    const margin = 1
    const isInside =
      lonDegrees > margin &&
      lonDegrees < 120 - margin &&
      latDegrees > margin &&
      latDegrees < 60 - margin
    const isOutside =
      lonDegrees < -margin ||
      lonDegrees > 120 + margin ||
      latDegrees < -margin ||
      latDegrees > 60 + margin
    if (isInside) {
      numInner++
      expect(Math.abs(east)).toBeLessThan(1e-3 * north)
    } else if (isOutside) {
      numOuter++
      expect(Math.abs(north)).toBeLessThan(1e-3 * east)
    }
  }
  expect(numInner).toBeGreaterThan(50)
  expect(numOuter).toBeGreaterThan(50)

  // A new lead time on the same grid needs no new lookup.
  visualiser.setVelocityField(
    new NestedVelocityField([
      new CurvilinearVelocityField(
        grid,
        new Float32Array(nx * ny).fill(10),
        new Float32Array(nx * ny).fill(0)
      ),
      outer
    ]),
    false
  )
  visualiser.renderFrame(0.01)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  // Switching back reuses the already prepared regular-grid variant.
  visualiser.setVelocityField(outer, true)
  const regular = internals.programs.get(mercatorShaderData)
  expect(regular).not.toBeNull()
  expect(regular).not.toBe(programs)
  expect(regular!.propagate.findUniformLocation('u_field_count')).toBeNull()
  visualiser.renderFrame(0.01)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('switches between regular and nested fields, each with their own shaders', async () => {
  const gl = createContext()
  gl.getExtension('EXT_color_buffer_float')
  const sources: string[] = []
  const shaderSource = gl.shaderSource.bind(gl)
  gl.shaderSource = (shader, source) => {
    sources.push(source)
    shaderSource(shader, source)
  }
  const isMultiGrid = (source: string) =>
    source.includes('#define MULTI_GRID_FIELD')
  // Both the density correction and the heatmap sample the field.
  const visualiser = await createVisualiser(
    gl,
    500,
    { ...createOptions(), adaptiveDensity: true, densityHeatmap: true },
    createColormap()
  )
  const internals = visualiser as unknown as VisualiserInternals
  const regular = globalField(() => [10, 0])
  const draw = () => {
    visualiser.setView(worldView(1000))
    for (let i = 0; i < 3; i++) visualiser.renderFrame(0.05)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  }

  visualiser.setVelocityField(regular, true)
  visualiser.start()
  draw()
  const regularPrograms = internals.programs.get(mercatorShaderData)
  expect(regularPrograms).not.toBeNull()
  // A regular field compiles nothing for the other kind.
  expect(sources.some(isMultiGrid)).toBe(false)

  const grid = new CurvilinearGrid(2, 2, [0, 90, 0, 90], [0, 0, 60, 60])
  const inner = new CurvilinearVelocityField(grid, [0, 0, 0, 0], [9, 9, 9, 9])
  const nested = new NestedVelocityField([inner, regular])
  visualiser.setVelocityField(nested, true)
  // Drawing waits for the shaders instead of failing.
  draw()
  await visualiser.prepare(mercatorShaderData)
  draw()
  const nestedPrograms = internals.programs.get(mercatorShaderData)
  expect(nestedPrograms).not.toBeNull()
  expect(nestedPrograms).not.toBe(regularPrograms)
  const numCompiled = sources.length

  // Neither kind is compiled again.
  visualiser.setVelocityField(regular, false)
  draw()
  expect(internals.programs.get(mercatorShaderData)).toBe(regularPrograms)
  visualiser.setVelocityField(nested, false)
  draw()
  expect(internals.programs.get(mercatorShaderData)).toBe(nestedPrograms)
  expect(sources.length).toBe(numCompiled)
  visualiser.destruct()
})

test.each(['regular', 'EPSG:3857', 'regular fallback', 'curvilinear'] as const)(
  'multi-grid domain edges have flow on all four sides: %s',
  async kind => {
    const gl = createContext()
    const n = 128
    const v = await createVisualiser(
      gl,
      n,
      createOptions({ inflowSeeding: true, boundaryOverlay: true, maxAge: 5 }),
      createColormap()
    )
    // Longitudes -100..0, latitudes -45..45 (or their metres). No edge is exact
    // in float32 Web Mercator, and some round outwards.
    const isMercator = kind === 'EPSG:3857'
    const lonLatGrid: RegularGrid = {
      crs: 'EPSG:4326', nx: 10, ny: 10, x0: -95, y0: 40.5, dx: 10, dy: -9
    }
    const mercatorGrid: RegularGrid = {
      crs: 'EPSG:3857',
      nx: 10,
      ny: 10,
      x0: -9_500_003.7,
      y0: -4_300_001.3,
      dx: 1_000_000,
      dy: 1_000_000
    }
    // Column 0 or 9 and row 0 or 9 are the edge cells.
    const createField = (
      flow: [number, number],
      isMissing: (column: number, row: number) => boolean = () => false
    ) => {
      const components = [0, 1].map(axis =>
        Float32Array.from({ length: 100 }, (_, i) =>
          isMissing(i % 10, Math.floor(i / 10)) ? NaN : flow[axis]!
        )
      ) as [Float32Array, Float32Array]
      const regular = RegularVelocityChunk.fromComponents(
        isMercator ? mercatorGrid : lonLatGrid,
        ...components
      )
      if (kind === 'regular fallback') {
        const small = new CurvilinearGrid(
          2, 2, [-60, -50, -60, -50], [-5, -5, 5, 5]
        )
        return new NestedVelocityField([
          new CurvilinearVelocityField(
            small,
            new Float32Array(4).fill(flow[0]),
            new Float32Array(4).fill(flow[1])
          ),
          regular
        ])
      }
      if (kind === 'curvilinear') {
        const coordinate = (f: (column: number, row: number) => number) =>
          Float32Array.from({ length: 100 }, (_, i) =>
            f(i % 10, Math.floor(i / 10))
          )
        return new CurvilinearVelocityField(
          new CurvilinearGrid(
            10,
            10,
            coordinate(column => -100 + (column * 100) / 9),
            coordinate((_, row) => 45 - row * 10)
          ),
          ...components
        )
      }
      return new NestedVelocityField([regular])
    }

    const bounds = mercatorBoundsOf(createField([1, 0]))
    const x = 0.5 * (bounds.west + bounds.east) * WIDTH
    const y = (1 - 0.5 * (bounds.north + bounds.south)) * HEIGHT
    // Just inside each edge; readPixels counts rows from the south.
    const pixels = {
      west: [bounds.west * WIDTH + 1, y],
      east: [bounds.east * WIDTH - 1, y],
      south: [x, (1 - bounds.south) * HEIGHT + 1],
      north: [x, (1 - bounds.north) * HEIGHT - 1]
    } as const
    const toLon = (mx: number) => (mx - 0.5) * 2 * Math.PI
    const toLat = (my: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * my)))
    const edges = {
      west: toLon(bounds.west),
      east: toLon(bounds.east),
      south: toLat(bounds.south),
      north: toLat(bounds.north)
    }
    type Side = keyof typeof pixels
    const colorAt = (side: Side) => {
      const pixel = new Uint8Array(4)
      gl.readPixels(
        Math.floor(pixels[side][0]),
        Math.floor(pixels[side][1]),
        1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel
      )
      return Array.from(pixel.slice(0, 3))
    }
    // Moves particles out over one side, and returns where they end up.
    const exitOver = (side: Side, flow: [number, number]) => {
      const isX = flow[0] !== 0
      const other = isX ? toLat(1 - y / HEIGHT) : toLon(x / WIDTH)
      const start = edges[side] - 1e-5 * Math.sign(flow[0] + flow[1])
      writeParticles(
        v,
        createParticleData(n, () =>
          isX
            ? [start, other, Math.sign(flow[0]), 0]
            : [other, start, 0, Math.sign(flow[1])]
        ),
        new Float32Array(n).fill(1)
      )
      propagate(v, 0.02, 1)
      return { ...readParticles(gl, v, n), axis: isX ? 0 : 1 }
    }

    v.setVelocityField(createField([10, 0]), true)
    await v.prepare(mercatorShaderData)
    v.setView(worldView(5000))
    v.start()
    for (const [inlet, outlet, flow] of [
      ['west', 'east', [10, 0]],
      ['east', 'west', [-10, 0]],
      ['south', 'north', [0, 10]],
      ['north', 'south', [0, -10]]
    ] as [Side, Side, [number, number]][]) {
      v.setVelocityField(createField(flow), true)
      v.renderFrame(1 / 60)
      expect(colorAt(inlet), `inflow at ${inlet}`).toEqual([0, 224, 89])
      expect(colorAt(outlet), `outflow at ${outlet}`).toEqual([255, 31, 31])

      const { data, ages, axis } = exitOver(outlet, flow)
      let numSeeded = 0
      for (let i = 0; i < n; i++) {
        const distance = Math.abs(data[4 * i + axis]! - edges[inlet])
        if (distance < 0.01 && Math.abs(ages[i]! - 1.02) < 1e-4) numSeeded++
      }
      expect(numSeeded / n, `seeded at ${inlet}`).toBeGreaterThan(0.95)

      // Edge cells without a value are not looked past.
      const isXMissing = flow[0] !== 0
      v.setVelocityField(
        createField(flow, (column, row) =>
          isXMissing ? column % 9 === 0 : row % 9 === 0
        ),
        true
      )
      v.renderFrame(1 / 60)
      expect(colorAt(inlet), `masked ${inlet}`).toEqual([140, 140, 140])
      expect(colorAt(outlet), `masked ${outlet}`).toEqual([140, 140, 140])
      const masked = exitOver(outlet, flow)
      for (let i = 0; i < n; i++) expect(masked.ages[i]).toBe(0)
    }
    expect(gl.getError()).toBe(gl.NO_ERROR)
    v.destruct()
  }
)

test('a failed upload keeps the previous field in the visualiser and the layer', async () => {
  const gl = createContext()
  const layer = new GeographicStreamlineLayer('test-failure', {
    numParticles: 16,
    colormap: createColormap(),
    visualiserOptions: createOptions(),
    spawnTableSize: 8
  })
  const map = {
    getCanvas: () => ({ clientWidth: WIDTH, clientHeight: HEIGHT }),
    on: vi.fn(),
    off: vi.fn(),
    triggerRepaint: vi.fn()
  } as unknown as MapLibreMap
  layer.onAdd(map, gl)
  try {
    await layer.waitForInitialisation()
    const visualiser = layer.visualiser!
    const outer = globalField(() => [10, 0], 10)
    const first = new NestedVelocityField([regionalOverlayField(), outer])
    layer.setVelocityField(first)
    await visualiser.prepare(mercatorShaderData)
    visualiser.setView(worldView(5000))
    const frame = () => {
      visualiser.renderFrame(0.01)
      expect(gl.getError()).toBe(gl.NO_ERROR)
    }
    frame()

    const upload = gl.texSubImage2D.bind(gl) as (...args: unknown[]) => void
    let numUploads = 0
    const spy = vi.spyOn(gl, 'texSubImage2D').mockImplementation(((
      ...args: unknown[]
    ) => {
      if (++numUploads === 2) throw new Error('Upload failed.')
      upload(...args)
    }) as typeof gl.texSubImage2D)
    const second = new NestedVelocityField([regionalOverlayField(), outer])
    expect(() => layer.setVelocityField(second)).toThrow('Upload failed.')
    spy.mockRestore()
    const fieldOfLayer = () =>
      (layer as unknown as { field: unknown }).field
    expect(visualiser.velocityField).toBe(first)
    expect(fieldOfLayer()).toBe(first)
    frame()

    // A lookup texture that is too large for the context fails up front too.
    const tooLarge = new CurvilinearVelocityField(
      new CurvilinearGrid(2, 2, [0, 1, 0, 1], [0, 0, 1, 1], {
        lookupSize: (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) + 1
      }),
      [1, 1, 1, 1],
      [1, 1, 1, 1]
    )
    expect(() => layer.setVelocityField(tooLarge)).toThrow('lookup size')
    expect(visualiser.velocityField).toBe(first)
    expect(fieldOfLayer()).toBe(first)
    frame()

    layer.setVelocityField(second)
    expect(visualiser.velocityField).toBe(second)
    expect(fieldOfLayer()).toBe(second)
    frame()
  } finally {
    layer.onRemove()
  }
})

test('the boundary overlay does not look past edge cells smaller than a lookup texel', async () => {
  const gl = createContext()
  const v = await createVisualiser(
    gl,
    16,
    createOptions({ boundaryOverlay: true }),
    createColormap()
  )
  // Longitudes -100..0, latitudes -45..45. The outer cells are 0.05° wide;
  // half a texel of the 256-texel lookup is 0.2°.
  const n = 10
  const spread = (i: number, low: number, high: number) => {
    if (i === 0) return low
    if (i === n - 1) return high
    return low + 0.05 + ((i - 1) * (high - low - 0.1)) / (n - 3)
  }
  type Cells = (column: number, row: number) => boolean
  const isEdge: Cells = (column, row) => column % 9 === 0 || row % 9 === 0
  // Without the cells halfway each edge, where the overlay is read. The bounds
  // stay the same, but the mesh starts 0.05° further in.
  const isHole: Cells = (column, row) => {
    const isMiddle = (i: number) => i > 2 && i < 7
    return (
      (column % 9 === 0 && isMiddle(row)) || (row % 9 === 0 && isMiddle(column))
    )
  }
  const createField = (
    flowAt: (column: number, row: number) => [number, number],
    hasCoordinates: Cells = () => true
  ) => {
    const array = (f: (column: number, row: number) => number) =>
      Float64Array.from({ length: n * n }, (_, i) =>
        f(i % n, Math.floor(i / n))
      )
    const grid = new CurvilinearGrid(
      n,
      n,
      array((column, row) =>
        hasCoordinates(column, row) ? spread(column, -100, 0) : NaN
      ),
      array((_, row) => spread(row, -45, 45)),
      { lookupSize: 256 }
    )
    return new CurvilinearVelocityField(
      grid,
      array((column, row) => flowAt(column, row)[0]),
      array((column, row) => flowAt(column, row)[1])
    )
  }

  const bounds = mercatorBoundsOf(createField(() => [1, 0]))
  const x = 0.5 * (bounds.west + bounds.east) * WIDTH
  const y = (1 - 0.5 * (bounds.north + bounds.south)) * HEIGHT
  // Just inside each edge; readPixels counts rows from the south.
  const pixels = {
    west: [bounds.west * WIDTH + 1, y],
    east: [bounds.east * WIDTH - 1, y],
    south: [x, (1 - bounds.south) * HEIGHT + 1],
    north: [x, (1 - bounds.north) * HEIGHT - 1]
  } as const
  type Side = keyof typeof pixels
  const GREEN = [0, 224, 89]
  const RED = [255, 31, 31]
  const GREY = [140, 140, 140]
  v.setVelocityField(createField(() => [10, 0]), true)
  await v.prepare(mercatorShaderData)
  v.setView(worldView(5000))
  v.start()

  for (const [inlet, outlet, flow] of [
    ['west', 'east', [10, 0]],
    ['east', 'west', [-10, 0]],
    ['south', 'north', [0, 10]],
    ['north', 'south', [0, -10]]
  ] as [Side, Side, [number, number]][]) {
    const opposite: [number, number] = [-flow[0], -flow[1]]
    const missing: [number, number] = [NaN, NaN]
    const masked = createField((...cell) => (isEdge(...cell) ? missing : flow))
    const hole = createField(() => flow, (...cell) => !isHole(...cell))
    const below = createField(() => opposite)
    const cases: [string, VelocityField, number[], number[]][] = [
      ['valid', createField(() => flow), GREEN, RED],
      [
        'only the edge cells flow this way',
        createField((...cell) => (isEdge(...cell) ? flow : opposite)),
        GREEN,
        RED
      ],
      ['masked', masked, GREY, GREY],
      ['no coordinates', hole, GREY, GREY],
      ['masked, nested', new NestedVelocityField([masked, below]), RED, GREEN],
      ['no coordinates, nested', new NestedVelocityField([hole, below]), RED, GREEN]
    ]
    for (const [name, field, inletColor, outletColor] of cases) {
      v.setVelocityField(field, true)
      v.renderFrame(1 / 60)
      for (const [side, color] of [
        [inlet, inletColor],
        [outlet, outletColor]
      ] as const) {
        const pixel = new Uint8Array(4)
        gl.readPixels(
          Math.floor(pixels[side][0]),
          Math.floor(pixels[side][1]),
          1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel
        )
        expect
          .soft(Array.from(pixel.slice(0, 3)), `${name}, ${side} edge`)
          .toEqual(color)
      }
    }
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})
