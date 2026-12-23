import { expect, test, vi } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import { Colormap } from '@/utils/colormap'
import { TrailParticleShape } from '@/utils/particle-texture'
import { VelocityImage } from '@/utils/velocity-image'
import {
  assertMagnitudeColoredParticleBlending,
  createWebGl2Context,
  readTexture
} from './utils'
import {
  attachedTexture,
  fillTrailTexture,
  readPixel,
  renderOn
} from './utils/framebuffer'
import {
  createParticleData,
  createSpriteUrl,
  initialiseParticles,
  readParticles
} from './utils/particles'
import { expectPendingDensityCleanup, trackResources } from './utils/resources'
import {
  createConstantVelocityImage,
  createVelocityImage,
  createVelocityImageFromFunction
} from './utils/velocity'
import { createColormap, createVisualiser } from './utils/visualiser'
import type { StreamlineVisualiserOptions } from '@/visualiser'

test('setDimensions attaches the new trail texture to the framebuffer', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const oldTexture = internals.trailTexture

  visualiser.setDimensions(32, 24)
  visualiser.setVelocityImage(createVelocityImage(32, 24), false)

  expect(attachedTexture(gl, internals.fadeRenderer.framebuffer)).toBe(
    internals.trailTexture
  )
  expect(gl.isTexture(oldTexture)).toBe(false)

  visualiser.start()
  visualiser.renderFrame(0.1)

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('trail resolution scales independently of the final viewport', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl, {
    options: { trailResolutionScale: 0.5 }
  })
  const viewport = vi.spyOn(gl, 'viewport')
  visualiser.start()
  visualiser.renderFrame(0.01)
  expect(viewport).toHaveBeenCalledWith(0, 0, 8, 8)
  expect(viewport).toHaveBeenLastCalledWith(0, 0, 16, 16)

  const texture = internals.trailTexture
  for (const scale of [0, -1, 1.1, Number.NaN]) {
    await expect(visualiser.updateOptions({ trailResolutionScale: scale }))
      .rejects.toThrow(RangeError)
  }
  expect(internals.trailTexture).toBe(texture)
  const storage = vi.spyOn(gl, 'texStorage2D')
  await visualiser.updateOptions({ trailResolutionScale: 0.25 })
  expect(gl.isTexture(texture)).toBe(false)
  expect(storage).toHaveBeenCalledWith(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4)
  visualiser.setDimensions(31, 1)
  expect(storage).toHaveBeenCalledWith(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 1)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('replaced velocity and colormap textures are deleted', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)

  const oldTextures = [
    internals.velocityTexture,
    internals.finalRenderer.colormapTexture
  ]

  visualiser.setVelocityImage(createVelocityImage(16, 16), true)
  expect(internals.velocityTexture).toBe(oldTextures[0])
  expect(gl.isTexture(internals.velocityTexture)).toBe(true)

  visualiser.setVelocityImage(createVelocityImage(32, 16), true)
  visualiser.setColorMap(createColormap())

  for (const texture of oldTextures) {
    expect(gl.isTexture(texture)).toBe(false)
  }

  expect(gl.isTexture(internals.velocityTexture)).toBe(true)
  expect(gl.isTexture(internals.finalRenderer.colormapTexture)).toBe(true)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('the trail texture starts cleared', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)

  visualiser.setDimensions(32, 24)

  expect(readTexture(gl, internals.trailTexture, 32, 24)).toEqual(
    new Uint8Array(32 * 24 * 4)
  )
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('resetting particles clears the trail texture in place', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const texture = internals.trailTexture

  fillTrailTexture(gl, internals, [1, 1, 1, 1])

  visualiser.setVelocityImage(createVelocityImage(16, 16), true)

  expect(internals.trailTexture).toBe(texture)
  expect(readTexture(gl, texture, 16, 16)).toEqual(new Uint8Array(16 * 16 * 4))
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('fading decreases trail alpha in place and keeps its colour', async () => {
  const gl = createWebGl2Context()
  const { internals } = await createVisualiser(gl)

  fillTrailTexture(gl, internals, [1, 0.5, 0, 200 / 255])

  internals.fadeRenderer.render(50 / 255)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)

  let pixels = readTexture(gl, internals.trailTexture, 16, 16)

  expect(Array.from(pixels.subarray(0, 4))).toEqual([255, 128, 0, 150])
  expect(new Set(pixels).size).toBe(4)

  // Alpha is clamped to zero.
  internals.fadeRenderer.render(1)

  pixels = readTexture(gl, internals.trailTexture, 16, 16)

  expect(Array.from(pixels.subarray(0, 4))).toEqual([255, 128, 0, 0])
  expect(gl.isEnabled(gl.BLEND)).toBe(false)
  expect(gl.getParameter(gl.BLEND_EQUATION_RGB)).toBe(gl.FUNC_ADD)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('renderFrame renders without errors with substeps', async () => {
  const gl = createWebGl2Context()
  const { visualiser } = await createVisualiser(gl, {
    options: { maxDt: Infinity }
  })

  visualiser.start()

  // The minimum time step is 1.25 s for this velocity field and size,
  // so this results in 8 substeps.
  visualiser.renderFrame(10)
  visualiser.renderCopy()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('the velocity texture is uploaded once and shared', async () => {
  const gl = createWebGl2Context()
  const { internals } = await createVisualiser(gl)

  expect(internals.particlePropagator.velocityTexture).toBe(
    internals.velocityTexture
  )
  expect(internals.finalRenderer.velocityTexture).toBe(
    internals.velocityTexture
  )
})

test('planar external velocity textures stay caller-owned across updates and teardown', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl, { autoCleanup: false })
  const original = internals.velocityTexture
  const image = createVelocityImage(16, 16)
  const texture = image.toPlanarTexture(gl)
  const upload = vi.spyOn(gl, 'texSubImage2D')
  visualiser.setVelocityTexture(texture, image, false)
  expect(gl.isTexture(original)).toBe(false)
  expect(internals.particlePropagator.velocityTexture).toBe(texture)
  expect(internals.finalRenderer.velocityTexture).toBe(texture)
  visualiser.setVelocityTexture(texture, image, true)
  expect(upload).not.toHaveBeenCalled()
  visualiser.start()
  visualiser.renderFrame(1 / 60)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  visualiser.setVelocityImage(image, false)
  expect(internals.velocityTexture).not.toBe(texture)
  expect(gl.isTexture(texture)).toBe(true)
  visualiser.setVelocityTexture(texture, image, false)
  visualiser.destruct()
  expect(gl.isTexture(texture)).toBe(true)
  gl.deleteTexture(texture)
})

test('rejects a foreign velocity texture before replacing the current field', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const original = internals.velocityTexture
  const other = createWebGl2Context()
  const image = createVelocityImage(16, 16)
  const texture = image.toPlanarTexture(other)
  expect(() => visualiser.setVelocityTexture(texture, image, true)).toThrow(/context/)
  expect(internals.velocityTexture).toBe(original)
  other.deleteTexture(texture)
})

test('reuses compatible velocity storage and respects eight-byte unpack alignment', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl, { width: 3, height: 2 })
  const original = internals.velocityTexture
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 8)
  const data = new Uint8Array(24).fill(42)
  visualiser.setVelocityImage(new VelocityImage(data, 3, 2, 0, 0, 1, 1), false)
  expect(internals.velocityTexture).toBe(original)
  expect(readTexture(gl, original, 3, 2)).toEqual(
    new Uint8Array(Array(6).fill([42, 42, 42, 255]).flat())
  )
  expect(gl.getParameter(gl.UNPACK_ALIGNMENT)).toBe(8)

  const rgb = new VelocityImage(data.subarray(0, 18), 3, 2, 0, 0, 1, 1)
  visualiser.setVelocityImage(rgb, false)
  const replacement = internals.velocityTexture
  expect(replacement).toBe(original)
  visualiser.setVelocityImage(rgb, false)
  expect(internals.velocityTexture).toBe(replacement)
  visualiser.setVelocityImage(createVelocityImage(4, 2), false)
  expect(gl.isTexture(replacement)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('destruct deletes all textures and framebuffers', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl, {
    autoCleanup: false
  })

  const textures = [
    internals.velocityTexture,
    internals.finalRenderer.colormapTexture,
    internals.trailTexture
  ]
  const framebuffer = internals.fadeRenderer.framebuffer

  visualiser.destruct()

  for (const texture of textures) {
    expect(gl.isTexture(texture)).toBe(false)
  }

  expect(gl.isFramebuffer(framebuffer)).toBe(false)
})

test('MagnitudeColoredParticles blends without double-premultiplication and respects particleOverlayOpacity', async () => {
  const gl = createWebGl2Context()

  const colormap = new Colormap(
    [0, 1],
    [
      { r: 0, g: 0, b: 255 },
      { r: 255, g: 0, b: 0 }
    ]
  )

  const { visualiser, internals } = await createVisualiser(gl, {
    numParticles: 16,
    options: {
      style: StreamlineStyle.MagnitudeColoredParticles
    },
    colormap,
    velocityImage: createConstantVelocityImage(16, 16, 1, 0)
  })

  visualiser.start()

  fillTrailTexture(gl, internals, [1, 1, 1, 128 / 255])

  await assertMagnitudeColoredParticleBlending({
    gl,
    width: 16,
    height: 16,
    drawComposite: () => visualiser.renderCopy(),
    setOpacity: particleOverlayOpacity =>
      visualiser.updateOptions({ particleOverlayOpacity })
  })

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('ParticlesOnly and MagnitudeColoredParticles early-out on empty trails and mask missing velocity', async () => {
  const gl = createWebGl2Context()
  const width = 16
  const height = 16

  // Left half missing (NaN), right half valid velocity (1, 0).
  const velocityImage = createVelocityImageFromFunction(width, height, x =>
    x < width / 2 ? [Number.NaN, Number.NaN] : [1, 0]
  )

  const { visualiser, internals } = await createVisualiser(gl, {
    width,
    height,
    numParticles: 16,
    options: {
      style: StreamlineStyle.ParticlesOnly,
      particleColor: '#3366cc',
      particleOverlayOpacity: 0.5
    },
    velocityImage
  })

  visualiser.start()

  const readRgb = (x: number, y: number) => readPixel(gl, x, y).slice(0, 3)

  const drawOn = (background: [number, number, number, number]) =>
    renderOn(gl, visualiser, width, height, background)

  const missingX = width / 4
  const validX = (3 * width) / 4
  const y = height / 2

  // ParticlesOnly with empty trail texture leaves background untouched.
  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  drawOn([0, 1, 0, 1])

  expect(readRgb(missingX, y)).toEqual([0, 255, 0])
  expect(readRgb(validX, y)).toEqual([0, 255, 0])

  // ParticlesOnly with full trail draws particleColor at
  // particleOverlayOpacity on valid cells only.
  fillTrailTexture(gl, internals, [1, 1, 1, 1])
  drawOn([0, 0, 0, 1])

  expect(readRgb(missingX, y)).toEqual([0, 0, 0])

  const validParticle = readRgb(validX, y)

  expect(
    Math.abs(validParticle[0]! - Math.round(51 * 0.5))
  ).toBeLessThanOrEqual(1)
  expect(
    Math.abs(validParticle[1]! - Math.round(102 * 0.5))
  ).toBeLessThanOrEqual(1)
  expect(
    Math.abs(validParticle[2]! - Math.round(204 * 0.5))
  ).toBeLessThanOrEqual(1)

  // ParticlesOnly ignores the colormap.
  const redColormap = new Colormap(
    [0, 1],
    [
      { r: 255, g: 0, b: 0 },
      { r: 255, g: 0, b: 0 }
    ]
  )

  visualiser.setColorMap(redColormap)
  drawOn([0, 0, 0, 1])

  expect(readRgb(validX, y)).toEqual(validParticle)

  // MagnitudeColoredParticles early-outs on empty trails
  // and masks missing velocity cells.
  await visualiser.updateOptions({
    style: StreamlineStyle.MagnitudeColoredParticles,
    particleOverlayOpacity: 1.0
  })

  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  drawOn([0, 1, 0, 1])

  expect(readRgb(missingX, y)).toEqual([0, 255, 0])
  expect(readRgb(validX, y)).toEqual([0, 255, 0])

  fillTrailTexture(gl, internals, [1, 1, 1, 1])
  drawOn([0, 0, 0, 1])

  expect(readRgb(missingX, y)).toEqual([0, 0, 0])
  expect(readRgb(validX, y)).toEqual([255, 0, 0])

  // Empty trails on a transparent canvas leave RGBA untouched.
  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  drawOn([0, 0, 0, 0])

  expect(readPixel(gl, validX, y)).toEqual([0, 0, 0, 0])
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('loads a sprite into a WebGL texture in a worker', async () => {
  const sprite = await createSpriteUrl()
  const worker = new Worker(new URL('./utils/sprite-worker.ts', import.meta.url), {
    type: 'module'
  })
  try {
    const loaded = new Promise<boolean | string>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data)
      worker.onerror = event => reject(new Error(event.message))
    })
    worker.postMessage(sprite.href)
    expect(await loaded).toBe(true)
  } finally {
    worker.terminate()
    URL.revokeObjectURL(sprite.href)
  }
})

test('option updates preserve unrelated textures and refresh active sprites', async () => {
  const gl = createWebGl2Context()
  const { visualiser } = await createVisualiser(gl)
  const spriteUrl = await createSpriteUrl()
  const original = spriteUrl.href
  const replacement = await createSpriteUrl()
  try {
    const trailParticleOptions = { shape: TrailParticleShape.Rectangle, aspectRatio: 2 }
    await visualiser.updateOptions({ spriteUrl, trailParticleOptions })
    const create = vi.spyOn(gl, 'createTexture')
    await visualiser.updateOptions({ boundaryOverlay: true, speedFactor: 2 })
    expect(create).not.toHaveBeenCalled()
    trailParticleOptions.aspectRatio = 3
    await visualiser.updateOptions({ trailParticleOptions })
    expect(create).toHaveBeenCalledTimes(1)
    spriteUrl.href = replacement.href
    await Promise.all([
      visualiser.updateOptions({ spriteUrl }),
      visualiser.updateOptions({ boundaryOverlay: false })
    ])
    expect(create).toHaveBeenCalledTimes(2)
    await visualiser.updateOptions({ particleSize: visualiser.options.particleSize + 1 })
    expect(create).toHaveBeenCalledTimes(4)
    vi.stubGlobal('devicePixelRatio', globalThis.devicePixelRatio * 2)
    await visualiser.updateOptions({})
    expect(create).toHaveBeenCalledTimes(6)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    vi.unstubAllGlobals()
    URL.revokeObjectURL(original)
    URL.revokeObjectURL(replacement.href)
  }
})

test('planar density heatmap and correction can be toggled independently', async () => {
  const gl = createWebGl2Context()
  const { visualiser } = await createVisualiser(gl)

  visualiser.start()

  for (const options of [
    { densityHeatmap: true },
    { adaptiveDensity: true },
    { densityHeatmap: false },
    { adaptiveDensity: false }
  ]) {
    await visualiser.updateOptions(options)
    visualiser.renderFrame(0.05)
    visualiser.renderFrame(0.05)

    expect(gl.getError()).toBe(gl.NO_ERROR)
  }
})

test.each([3, 4])('planar sampling interpolates and masks %i-channel velocities', async channels => {
  const gl = createWebGl2Context()
  const pixels = [[0, 0, 0, 255], [200, 0, 0, 1], [255, 255, 0, 255], [99, 99, 0, 0]]
  const raw = new Uint8Array(pixels.flatMap(pixel => pixel.slice(0, channels)))
  const { visualiser, internals } = await createVisualiser(gl, {
    velocityImage: new VelocityImage(raw, 4, 1, 0, 0, 1, 1),
    options: { speedFactor: 1, speedExponent: 1 }
  })
  visualiser.start()
  const positions = [-0.5, -0.125, 0.25, 0.75]
  initialiseParticles(internals, createParticleData(64, i => [positions[i % 4]!, 0, 1, 0]), 1)
  visualiser.renderFrame(0)
  const { data } = readParticles(gl, internals, 64)
  expect(data[2]).toBeCloseTo(100 / 255, 2)
  expect(data[6]).toBeCloseTo(200 / 255, 2)
  expect(data[10]).toBe(0)
  expect(data[14]).toBeCloseTo(channels === 4 ? 0 : 99 / 255, 2)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar inflow recycles exiting particles on the opposite edge without resetting ages', async () => {
  const gl = createWebGl2Context()

  const raw = new Uint8Array(16 * 16 * 4).fill(255)
  for (let i = 0; i < 256; i++) {
    raw[4 * i + 1] = 0
  }

  const { visualiser, internals } = await createVisualiser(gl, {
    velocityImage: new VelocityImage(raw, 16, 16, 0, 0, 1, 1)
  })

  await visualiser.updateOptions({
    inflowSeeding: true,
    boundaryOverlay: true
  })

  visualiser.start()

  const data = createParticleData(64, i => [0.999, i / 64, 0.1, 0])

  initialiseParticles(internals, data, 1)

  visualiser.renderFrame(0.02)

  const { data: updated, ages } = readParticles(gl, internals, 64)

  for (let i = 0; i < 64; i++) {
    expect(updated[4 * i]!).toBeLessThan(-0.997)
    expect(updated[4 * i]!).toBeGreaterThanOrEqual(-1)
    expect(ages[i]).toBeCloseTo(1.02)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar inflow fallback resets particle age when no valid inlet exists', async () => {
  const gl = createWebGl2Context()

  // Outflow on both west (u = -1) and east (u = +1),
  // with zero vertical flow.
  const raw = new Uint8Array(16 * 16 * 4)

  for (let row = 0; row < 16; row++) {
    for (let col = 0; col < 16; col++) {
      const idx = 4 * (row * 16 + col)

      raw[idx] = col < 8 ? 0 : 254
      raw[idx + 1] = 0
      raw[idx + 2] = 0
      raw[idx + 3] = 255
    }
  }

  const { visualiser, internals } = await createVisualiser(gl, {
    velocityImage: new VelocityImage(raw, 16, 16, -1, 0, 2, 0)
  })

  await visualiser.updateOptions({ inflowSeeding: true })
  visualiser.start()

  const data = createParticleData(64, i => [0.999, i / 64, 0.1, 0])

  initialiseParticles(internals, data, 1)

  visualiser.renderFrame(0.02)

  const { ages } = readParticles(gl, internals, 64)

  for (const age of ages) {
    expect(age).toBe(0)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar adaptive density favours the empty wet half, renders heatmap on renderFrame and renderCopy, and labels boundary overlay', async () => {
  const gl = createWebGl2Context()

  gl.canvas.width = 64
  gl.canvas.height = 64
  gl.viewport(0, 0, 64, 64)

  const n = 2048

  // Eastward flow everywhere except the top quarter,
  // which is dry/missing.
  const raw = new Uint8Array(16 * 16 * 4)

  for (let row = 0; row < 16; row++) {
    for (let col = 0; col < 16; col++) {
      const idx = 4 * (row * 16 + col)
      const wet = row >= 4

      raw[idx] = wet ? 254 : 255
      raw[idx + 1] = wet ? 0 : 255
      raw[idx + 2] = 0
      raw[idx + 3] = wet ? 255 : 0
    }
  }

  const { visualiser, internals } = await createVisualiser(gl, {
    width: 64,
    height: 64,
    numParticles: n,
    options: {
      style: StreamlineStyle.ParticlesOnly,
      speedFactor: 0.05,
      adaptiveDensity: true,
      densityHeatmap: true
    },
    velocityImage: new VelocityImage(raw, 16, 16, -1, 0, 2, 0)
  })

  visualiser.start()

  // Crowd particles into the left wet half.
  const data = createParticleData(n, i => {
    const x = -0.95 + 0.9 * ((i % 64) / 63)
    const y = -0.95 + 1.4 * (Math.floor(i / 64) / 31)

    return [x, y, 0.05, 0]
  })

  initialiseParticles(internals, data, 0.5)

  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)

  visualiser.renderFrame(0.05)

  // Empty right wet half shows blue heatmap on renderFrame.
  const rightPx = readPixel(gl, 48, 24)

  expect(rightPx[2]).toBeGreaterThan(rightPx[0] + 40)

  // The same heatmap is visible on renderCopy.
  gl.clear(gl.COLOR_BUFFER_BIT)
  visualiser.renderCopy()

  const copyPx = readPixel(gl, 48, 24)

  expect(copyPx[2]).toBeGreaterThan(copyPx[0] + 40)

  // Expire all particles. Respawns should favour the empty
  // right wet half and skip dry land (y > 0.5).
  initialiseParticles(internals, data, 10)

  visualiser.renderFrame(0.02)

  const { data: respawned } = readParticles(gl, internals, n)

  let rightWet = 0
  let totalWet = 0
  let dry = 0

  for (let i = 0; i < n; i++) {
    const x = respawned[4 * i]!
    const y = respawned[4 * i + 1]!

    if (y > 0.5) {
      dry++
    } else {
      totalWet++
      if (x > 0) rightWet++
    }
  }

  expect(rightWet / totalWet).toBeGreaterThan(0.6)
  expect(dry / n).toBeLessThan(0.02)

  // Boundary overlay: west inflow green, east outflow red.
  await visualiser.updateOptions({
    densityHeatmap: false,
    adaptiveDensity: false,
    boundaryOverlay: true
  })

  gl.clear(gl.COLOR_BUFFER_BIT)
  visualiser.renderFrame(0.02)

  expect(readPixel(gl, 1, 24).slice(0, 3)).toEqual([0, 224, 89])
  expect(readPixel(gl, 62, 24).slice(0, 3)).toEqual([255, 31, 31])

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('renders the final particle directly from a non-square particle count', async () => {
  const gl = createWebGl2Context()
  const width = 64
  const height = 64

  gl.canvas.width = width
  gl.canvas.height = height

  const numParticles = 6


  const { internals } = await createVisualiser(gl, {
    width,
    height,
    numParticles,
    options: {
      particleSize: 8,
      growthRate: 100
    },
    velocityImage: null
  })

  const data = createParticleData(numParticles, i =>
    i === numParticles - 1 ? [-0.5, 0, 1, 0] : [0, 0, 0, 0]
  )
  initialiseParticles(internals, data, 1)

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, width, height)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)

  const upload = vi.spyOn(gl, 'texSubImage2D')
  internals.particleRenderer.render(internals.particlePropagator.buffers, {
    scaleX: 1,
    scaleY: 1,
    offsetX: 0,
    offsetY: 0
  })

  expect(upload).not.toHaveBeenCalled()
  const pixels = new Uint8Array(width * height * 4)

  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)

  const alphaAt = (x: number, y: number) => pixels[(y * width + x) * 4 + 3]!

  // Last active particle must be rendered.
  expect(alphaAt(16, 32)).toBeGreaterThan(0)

  // Trailing slots must not be rendered.
  expect(alphaAt(48, 32)).toBe(0)

  let rightHalfMaxAlpha = 0

  for (let y = 0; y < height; y++) {
    for (let x = width / 2; x < width; x++) {
      rightHalfMaxAlpha = Math.max(rightHalfMaxAlpha, alphaAt(x, y))
    }
  }

  expect(rightHalfMaxAlpha).toBe(0)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar visualiser deletes all WebGLShaders after initialise', async () => {
  const gl = createWebGl2Context()
  const resources = trackResources(gl)

  const { visualiser } = await createVisualiser(gl, {
    autoCleanup: false
  })

  expect(resources.shaders.length).toBeGreaterThan(0)

  for (const shader of resources.shaders) {
    expect(gl.isShader(shader)).toBe(false)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)

  visualiser.destruct()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar visualiser animates particles with purely westward and southward velocity', async () => {
  const gl = createWebGl2Context()

  const { visualiser, internals } = await createVisualiser(gl, {
    velocityImage: createConstantVelocityImage(16, 16, -5, -3)
  })

  visualiser.start()

  expect(internals.dtMin).toBeGreaterThan(0)
  expect(Number.isFinite(internals.dtMin)).toBe(true)

  const data = createParticleData(64, () => [0.5, 0.5, -0.5, -0.3])

  initialiseParticles(internals, data, 0.5)

  visualiser.renderFrame(0.1)

  const { data: updated } = readParticles(gl, internals, 64)

  for (let i = 0; i < 64; i++) {
    expect(updated[4 * i]!).toBeLessThan(0.5)
    expect(updated[4 * i + 1]!).toBeLessThan(0.5)
    expect(updated[4 * i + 2]!).toBeLessThan(0)
    expect(updated[4 * i + 3]!).toBeLessThan(0)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('zero-velocity calm pixels produce finite particle positions without NaN', async () => {
  for (const speedExponent of [0, 1]) {
    const gl = createWebGl2Context()

    const { visualiser, internals } = await createVisualiser(gl, {
      options: { speedExponent },
      velocityImage: createConstantVelocityImage(16, 16, 0, 0)
    })

    visualiser.start()

    expect(internals.dtMin).toBe(Infinity)

    const data = createParticleData(64, () => [0, 0, 0.1, 0])

    initialiseParticles(internals, data, 0.5)

    visualiser.renderFrame(0.05)
    visualiser.renderFrame(0.05)

    const { data: updated, ages } = readParticles(gl, internals, 64)

    for (const value of updated) {
      expect(Number.isFinite(value)).toBe(true)
    }

    for (const age of ages) {
      expect(Number.isFinite(age)).toBe(true)
    }

    expect(gl.getError()).toBe(gl.NO_ERROR)
  }
})

test('planar perimeter tree weights inflow across sides, caches builds, and cleans up on destruct', async () => {
  const gl = createWebGl2Context()
  const resources = trackResources(gl)
  const n = 512

  // 32x32 planar grid:
  // Row 0 is north (y = +1).
  // Row 31 is south (y = -1).
  //
  // West inlet: 4 cells with u = +1.0.
  // South inlet: 16 cells with v = +0.25.
  //
  // Integrated flux:
  // West:  4 * 1.0  = 4
  // South: 16 * 0.25 = 4
  //
  // Expected approximately 50/50 split.

  const size = 32
  const u = new Float32Array(size * size).fill(0.5)
  const vy = new Float32Array(size * size).fill(0)

  for (let row = 0; row < size; row++) {
    if (row >= 14 && row < 18) {
      u[row * size] = 1
      u[row * size + 1] = 1
    } else {
      u[row * size] = Number.NaN
      vy[row * size] = Number.NaN
    }
  }

  for (let col = 0; col < size; col++) {
    if (col >= 8 && col < 24) {
      u[(size - 1) * size + col] = 0
      vy[(size - 1) * size + col] = 0.25
      u[(size - 2) * size + col] = 0
      vy[(size - 2) * size + col] = 0.25
    } else {
      u[(size - 1) * size + col] = Number.NaN
      vy[(size - 1) * size + col] = Number.NaN
    }
  }

  const { visualiser, internals } = await createVisualiser(gl, {
    width: 64,
    height: 64,
    numParticles: n,
    options: {
      style: StreamlineStyle.ParticlesOnly,
      maxAge: 5,
      inflowSeeding: true
    },
    velocityImage: VelocityImage.fromComponents(u, vy, size, size),
    autoCleanup: false
  })

  visualiser.start()

  const updateSpy = vi.spyOn(internals.perimeterTree, 'updateRow')

  const data = createParticleData(n, () => [0.9995, 0, 0.05, 0])

  initialiseParticles(internals, data, 1)

  visualiser.renderFrame(0.02)

  const { data: updated, ages } = readParticles(gl, internals, n)

  let west = 0
  let south = 0

  for (let i = 0; i < n; i++) {
    const x = updated[4 * i]!
    const y = updated[4 * i + 1]!

    expect(ages[i]).toBeCloseTo(1.02)

    if (x < -0.95) {
      west++
    } else if (y < -0.95) {
      south++
    }
  }

  expect(west + south).toBe(n)

  expect(west / n).toBeGreaterThan(0.3)
  expect(west / n).toBeLessThan(0.7)
  expect(south / n).toBeGreaterThan(0.3)
  expect(south / n).toBeLessThan(0.7)

  // Subsequent frames reuse the cached perimeter tree.
  expect(updateSpy).toHaveBeenCalledTimes(1)

  visualiser.renderFrame(0.02)
  visualiser.renderFrame(0.02)

  expect(updateSpy).toHaveBeenCalledTimes(1)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  visualiser.destruct()

  resources.expectDeleted()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar visualiser compiles DensityGrid lazily and deduplicates concurrent toggles', async () => {
  const gl = createWebGl2Context()
  const resources = trackResources(gl)
  const { visualiser: v } = await createVisualiser(gl)
  const internals = v as unknown as { density: unknown }
  expect(internals.density).toBeNull()
  const programsBeforeDensity = resources.programs.length

  v.start()
  v.renderFrame(0.05)
  expect(internals.density).toBeNull()
  expect(resources.programs.length).toBe(programsBeforeDensity)

  // Concurrent enable calls must share one lazy DensityGrid compilation.
  await Promise.all([
    v.updateOptions({ adaptiveDensity: true }),
    v.updateOptions({ densityHeatmap: true })
  ])
  expect(internals.density).not.toBeNull()
  // Planar DensityGrid compiles 5 programs (area, total, feedback, heat, planar count).
  expect(resources.programs.length).toBe(programsBeforeDensity + 5)

  v.renderFrame(0.05)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  for (const s of resources.shaders) expect(gl.isShader(s)).toBe(false)

  v.destruct()
  resources.expectDeleted()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar visualiser destructs in-flight lazy DensityGrid immediately without unhandled rejection', async () => {
  const gl = createWebGl2Context()
  const { visualiser: v } = await createVisualiser(gl, { autoCleanup: false })

  await expectPendingDensityCleanup(gl, v)
})

test('clamps large tab-resume dt to default maxDt while still resetting ages from raw dt', async () => {
  const gl = createWebGl2Context()
  const size = 64
  const numParticles = 64
  const { visualiser, internals } = await createVisualiser(gl, {
    width: size,
    height: size,
    numParticles: numParticles,
    velocityImage: createConstantVelocityImage(size, size, 1, 0),
    options: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 0.08, // dtMin = ((8 * 0.08 / 64) * 2) / 1 = 0.02 s
      maxAge: 10,
      adaptiveDensity: true
    }
  })
  visualiser.start()

  expect(internals.dtMin).toBeCloseTo(0.02, 6)

  const initialData = new Float32Array(numParticles * 4)
  for (let i = 0; i < numParticles; i++) {
    initialData.set([0, 0, 1, 0], 4 * i)
  }
  internals.particlePropagator.buffers.initialise(
    initialData,
    new Float32Array(numParticles).fill(0.5)
  )
  fillTrailTexture(gl, internals, [1, 1, 1, 200 / 255])

  const resetAgesSpy = vi.spyOn(internals.particlePropagator, 'resetAges')
  const updateSpy = vi.spyOn(internals.particlePropagator, 'update')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')
  const densitySpy = vi.spyOn(
    (
      visualiser as unknown as {
        density: { update(...args: unknown[]): boolean }
      }
    ).density,
    'update'
  )

  // Tab resume with raw dt = 5.0 s (> 0.1 * maxAge = 1.0 s), default maxDt = 0.1 s.
  visualiser.renderFrame(5.0)

  // Raw dt triggers age de-synchronisation.
  expect(resetAgesSpy).toHaveBeenCalledTimes(1)
  // Clamped dt (0.1 s) runs 5 substeps of 0.02 s instead of 32.
  expect(updateSpy).toHaveBeenCalledTimes(5)
  const totalDt = updateSpy.mock.calls.reduce((sum, [dtSub]) => sum + dtSub, 0)
  expect(totalDt).toBeCloseTo(0.1, 6)
  // Fade amount and density update receive clamped dt (0.1 s), preserving trails.
  expect(fadeSpy).toHaveBeenCalledTimes(1)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.1, 6)
  expect(densitySpy).toHaveBeenCalledTimes(1)
  expect(densitySpy.mock.calls[0]![0]).toBeCloseTo(0.1, 6)

  const trailPixels = readTexture(gl, internals.trailTexture, size, size)
  // Corner pixel (0, 0) was not overwritten by particles near centre; alpha
  // faded by ~0.1 (from 200 to ~175), not wiped to 0.
  expect(trailPixels[3]).toBeGreaterThan(150)

  const updated = new Float32Array(numParticles * 4)
  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, updated)
  let movedByClampedDt = 0
  for (let i = 0; i < numParticles; i++) {
    expect(Number.isFinite(updated[4 * i])).toBe(true)
    expect(Number.isFinite(updated[4 * i + 1])).toBe(true)
    if (
      Math.abs(updated[4 * i]! - 0.1) < 1e-4 &&
      Math.abs(updated[4 * i + 1]!) < 1e-4
    ) {
      movedByClampedDt++
    }
  }
  // Over 95% of particles have reset age <= 9.9 and advance by exactly 0.1 clip units.
  expect(movedByClampedDt).toBeGreaterThanOrEqual(55)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('respects custom maxDt and Infinity maxDt in StreamlineVisualiser', async () => {
  const gl = createWebGl2Context()
  const size = 64
  const { visualiser, internals } = await createVisualiser(gl, {
    width: size,
    height: size,
    numParticles: 32,
    velocityImage: createConstantVelocityImage(size, size, 1, 0),
    options: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 0.08, // dtMin = 0.02 s
      maxAge: 10,
      maxDt: 0.04
    }
  })
  visualiser.start()

  const updateSpy = vi.spyOn(internals.particlePropagator, 'update')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')

  visualiser.renderFrame(5.0)
  expect(updateSpy).toHaveBeenCalledTimes(2)
  expect(
    updateSpy.mock.calls.reduce((sum, [dtSub]) => sum + dtSub, 0)
  ).toBeCloseTo(0.04, 6)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.04, 6)

  await visualiser.updateOptions({ maxDt: Infinity })
  updateSpy.mockClear()
  fadeSpy.mockClear()

  visualiser.renderFrame(0.5)
  expect(updateSpy).toHaveBeenCalledTimes(25)
  expect(
    updateSpy.mock.calls.reduce((sum, [dtSub]) => sum + dtSub, 0)
  ).toBeCloseTo(0.5, 6)
  expect(fadeSpy.mock.calls[0]![0]).toBeCloseTo(0.5, 6)

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('handles zero, negative, and non-finite dt safely in StreamlineVisualiser', async () => {
  const gl = createWebGl2Context()
  const size = 32
  const numParticles = 32
  const { visualiser, internals } = await createVisualiser(gl, {
    width: size,
    height: size,
    numParticles: numParticles,
    velocityImage: createConstantVelocityImage(size, size, 1, 0),
    options: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 1,
      fadeAmountPerSecond: 1,
      maxDisplacement: 1,
      maxAge: 2
    }
  })
  visualiser.start()

  const initialData = new Float32Array(numParticles * 4)
  for (let i = 0; i < numParticles; i++) {
    initialData.set([0.25, -0.25, 1, 0], 4 * i)
  }
  internals.particlePropagator.buffers.initialise(
    initialData,
    new Float32Array(numParticles).fill(0.5)
  )

  const resetAgesSpy = vi.spyOn(internals.particlePropagator, 'resetAges')
  const updateSpy = vi.spyOn(internals.particlePropagator, 'update')
  const fadeSpy = vi.spyOn(internals.fadeRenderer, 'render')

  for (const invalidDt of [0, -0.5, Number.NaN, Infinity, -Infinity]) {
    updateSpy.mockClear()
    fadeSpy.mockClear()
    visualiser.renderFrame(invalidDt)
    expect(resetAgesSpy).not.toHaveBeenCalled()
    expect(fadeSpy).toHaveBeenCalledWith(0)
    expect(updateSpy).toHaveBeenCalledTimes(1)
    expect(updateSpy.mock.calls[0]![0]).toBe(0)
  }

  const data = new Float32Array(numParticles * 4)
  const ages = new Float32Array(numParticles)
  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)
  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.age)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)

  for (let i = 0; i < numParticles; i++) {
    expect(data[4 * i]).toBeCloseTo(0.25, 5)
    expect(data[4 * i + 1]).toBeCloseTo(-0.25, 5)
    expect(ages[i]).toBeCloseTo(0.5, 5)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

/** Renders frames of a particle moving right at `speed` CSS pixels per frame. */
async function renderTrail(
  dpr: number,
  speed: number,
  particleSize: number,
  options: Partial<StreamlineVisualiserOptions> = {}
) {
  vi.stubGlobal('devicePixelRatio', dpr)
  const [width, height] = [256 * dpr, 32 * dpr]
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl, {
    width,
    height,
    numParticles: 1,
    velocityImage: createConstantVelocityImage(4, 4, 1, 0),
    options: {
      particleSize,
      speedFactor: (speed * 60) / 16, // One clip unit is 16 CSS pixels high.
      speedExponent: 1,
      fadeAmountPerSecond: 0,
      growthRate: 1000,
      maxAge: 100,
      ...options
    }
  })
  internals.particlePropagator.buffers.initialise(
    new Float32Array([-0.9, 0.01, 1, 0]),
    new Float32Array([1])
  )
  visualiser.start()
  const update = vi.spyOn(internals.particlePropagator, 'update')
  const frames = Math.ceil(160 / speed)
  for (let i = 0; i < frames; i++) visualiser.renderFrame(1 / 60)

  const pixels = readTexture(gl, internals.trailTexture, width, height)
  let weakest = 255
  for (let x = width / 4; x < width / 2; x++) {
    let peak = 0
    for (let y = 0; y < height; y++) {
      peak = Math.max(peak, pixels[4 * (y * width + x) + 3]!)
    }
    weakest = Math.min(weakest, peak)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  return { substeps: update.mock.calls.length / frames, weakest }
}

// Rectangles that do not rotate are still stamped.
const stamped: Partial<StreamlineVisualiserOptions> = {
  trailParticleOptions: { shape: TrailParticleShape.Rectangle, doRotate: false }
}
const trailCases = [
  { trail: 'segments', options: {}, steps: [[1, 1], [8, 1], [12, 2], [50, 7]] },
  // Beyond the limit of 32 steps, segments become longer.
  { trail: 'short segments', options: { maxDisplacement: 0.1 }, steps: [[1.5, 2], [50, 32]] },
  { trail: 'stamps', options: stamped, steps: [[1, 1], [1.5, 2], [1.95, 2], [8, 8]] }
] as const

test.each(
  trailCases.flatMap(trailCase => [2, 3, 4, 6].map(particleSize => ({ ...trailCase, particleSize })))
)('substeps match and trails of $trail have no gaps at DPR 1 and 2 for $particleSize px particles', async ({ options, steps, particleSize }) => {
  try {
    for (const [speed, substeps] of steps) {
      for (const dpr of [1, 2]) {
        const trail = await renderTrail(dpr, speed, particleSize, options)
        expect(trail.substeps).toBe(substeps)
        // Gaps are 0; a 1 px dot between two pixels is about half as strong.
        expect(trail.weakest).toBeGreaterThan(64)
      }
    }
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a new device pixel ratio changes the time step without a resize', async () => {
  const { visualiser, internals } = await createVisualiser(createWebGl2Context())
  const before = internals.dtMin
  try {
    vi.stubGlobal('devicePixelRatio', globalThis.devicePixelRatio * 2)
    visualiser.setDimensions(16, 16)
    expect(internals.dtMin).toBeCloseTo(2 * before, 6)
  } finally {
    vi.unstubAllGlobals()
  }
})

test("trailResolutionScale 'auto' follows the device pixel ratio and particle size", async () => {
  const gl = createWebGl2Context()
  try {
    vi.stubGlobal('devicePixelRatio', 1)
    const { visualiser, internals } = await createVisualiser(gl, {
      options: { particleSize: 4, trailResolutionScale: 'auto' }
    })
    expect(internals.trail).toEqual({ width: 16, height: 16 })

    vi.stubGlobal('devicePixelRatio', 2)
    visualiser.setDimensions(16, 16)
    expect(internals.trail).toEqual({ width: 8, height: 8 })

    // The same texture size keeps the trails.
    const texture = internals.trailTexture
    fillTrailTexture(gl, internals, [1, 1, 1, 1])
    const before = readTexture(gl, texture, 8, 8)
    expect(before.some(value => value > 0)).toBe(true)
    visualiser.setDimensions(16, 16)
    await visualiser.updateOptions({ particleSize: 8 })
    await visualiser.updateOptions({ trailResolutionScale: 0.5 })
    await visualiser.updateOptions({ trailResolutionScale: 'auto' })
    expect(internals.trailTexture).toBe(texture)
    expect(readTexture(gl, texture, 8, 8)).toEqual(before)

    await visualiser.updateOptions({ particleSize: 2 })
    expect(internals.trail).toEqual({ width: 16, height: 16 })
    expect(gl.isTexture(texture)).toBe(false)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each([
  [2, 2],
  [3, 2],
  [4, 2],
  [8, 4]
])('draws %i px particles %i trail texels wide at DPR 2 and automatic scale', async (particleSize, texels) => {
  const gl = createWebGl2Context()
  try {
    vi.stubGlobal('devicePixelRatio', 2)
    const { visualiser, internals } = await createVisualiser(gl, {
      // All three scales (1, 2/3 and 1/2) give even texture sizes.
      // At 64, the 3 px case rounds to 43 texels and the centred quad
      // lands near texel centres, so coverage varies across GPUs.
      width: 60,
      height: 60,
      numParticles: 1,
      velocityImage: createConstantVelocityImage(4, 4, 1, 0),
      options: {
        particleSize,
        trailResolutionScale: 'auto',
        speedFactor: 1e-6,
        growthRate: 1000,
        maxAge: 100
      }
    })
    internals.particlePropagator.buffers.initialise(
      new Float32Array([0, 0, 1, 0]),
      new Float32Array([1])
    )
    visualiser.start()
    visualiser.renderFrame(1e-3)
    const { width, height } = internals.trail
    const pixels = readTexture(gl, internals.trailTexture, width, height)
    const columns = new Set<number>()
    for (let i = 0; i < width * height; i++) {
      if (pixels[4 * i + 3]! > 0) columns.add(i % width)
    }
    expect(columns.size).toBe(texels)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('the time step follows the speed curve', async () => {
  const { visualiser, internals } = await createVisualiser(createWebGl2Context(), {
    velocityImage: createConstantVelocityImage(4, 4, 0.25, 0),
    options: { speedFactor: 1, speedExponent: 1, maxDisplacement: 1 }
  })
  const linear = internals.dtMin
  // The curves meet at the end of the colormap, so slow flow is faster below it.
  const { end } = createColormap()
  const ratio = (exponent: number) => Math.pow(0.25 / end, exponent - 1)
  for (const exponent of [0.5, 2]) {
    await visualiser.updateOptions({ speedExponent: exponent })
    expect(internals.dtMin * ratio(exponent)).toBeCloseTo(linear, 6)
  }
  await visualiser.updateOptions({ speedExponent: 0 })
  expect(internals.dtMin).toBeCloseTo(0.25 * linear, 6)
})

test('the time step limits the distance in every direction', async () => {
  const dtMin = async (u: number, v: number) => {
    const { internals } = await createVisualiser(createWebGl2Context(), {
      width: 32,
      velocityImage: createConstantVelocityImage(4, 4, u, v),
      options: { speedFactor: 1, speedExponent: 1 }
    })
    return internals.dtMin
  }
  const straight = await dtMin(1, 0)
  expect(await dtMin(0, 1)).toBeCloseTo(straight, 6)
  expect(await dtMin(1, 1)).toBeCloseTo(straight / Math.SQRT2, 6)
})

test('an undefined maxDisplacement is the default of 1 CSS pixel', async () => {
  const { visualiser, internals } = await createVisualiser(createWebGl2Context(), {
    options: { maxDisplacement: 1 }
  })
  const before = internals.dtMin
  await visualiser.updateOptions({ maxDisplacement: undefined })
  expect(internals.dtMin).toBe(before)
})

test.each([0, -1, Number.NaN])('rejects a maxDisplacement of %s', async maxDisplacement => {
  const { visualiser } = await createVisualiser(createWebGl2Context())
  await expect(visualiser.updateOptions({ maxDisplacement })).rejects.toThrow(RangeError)
})
