import { expect, test, vi } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import type { ParticleRenderer } from '@/render/particles'
import type { ParticleBuffers } from '@/render/propagator'
import { Colormap } from '@/utils/colormap'
import { VelocityImage } from '@/utils/velocity-image'
import { StreamlineVisualiser } from '@/visualiser'
import {
  assertMagnitudeColoredParticleBlending,
  createWebGl2Context,
  readTexture
} from './utils'

interface VisualiserInternals {
  trailTexture: WebGLTexture
  velocityTexture: WebGLTexture
  fadeRenderer: {
    framebuffer: WebGLFramebuffer
    render(fadeAmount: number): void
  }
  particlePropagator: {
    velocityTexture: WebGLTexture
    buffers: ParticleBuffers
  }
  particleRenderer: ParticleRenderer
  finalRenderer: {
    velocityTexture: WebGLTexture
    colormapTexture: WebGLTexture
  }
}

function createColormap(): Colormap {
  return new Colormap(
    [0, 1],
    [
      { r: 0, g: 0, b: 0 },
      { r: 255, g: 255, b: 255 }
    ]
  )
}

function createVelocityImage(width: number, height: number): VelocityImage {
  const data = new Uint8Array(width * height * 4).fill(128)
  return new VelocityImage(data, width, height, -1, -1, 2, 2)
}

async function createVisualiser(
  gl: WebGL2RenderingContext
): Promise<[StreamlineVisualiser, VisualiserInternals]> {
  const visualiser = new StreamlineVisualiser(gl, 16, 16, 64, {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 2
  })
  await visualiser.initialise(createColormap())
  visualiser.setVelocityImage(createVelocityImage(16, 16), true)
  return [visualiser, visualiser as unknown as VisualiserInternals]
}

function attachedTexture(
  gl: WebGL2RenderingContext,
  framebuffer: WebGLFramebuffer
): WebGLTexture | null {
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  const texture = gl.getFramebufferAttachmentParameter(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME
  ) as WebGLTexture | null
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  return texture
}

function fillTrailTexture(
  gl: WebGL2RenderingContext,
  internals: VisualiserInternals,
  color: [number, number, number, number]
): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, internals.fadeRenderer.framebuffer)
  gl.clearColor(...color)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
}

test('setDimensions attaches the new trail texture to the framebuffer', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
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
  visualiser.destruct()
})

test('replaced velocity and colormap textures are deleted', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
  const oldTextures = [
    internals.velocityTexture,
    internals.finalRenderer.colormapTexture
  ]

  visualiser.setVelocityImage(createVelocityImage(16, 16), true)
  visualiser.setColorMap(createColormap())

  for (const texture of oldTextures) expect(gl.isTexture(texture)).toBe(false)
  expect(gl.isTexture(internals.velocityTexture)).toBe(true)
  expect(gl.isTexture(internals.finalRenderer.colormapTexture)).toBe(true)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('the trail texture starts cleared', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
  visualiser.setDimensions(32, 24)

  expect(readTexture(gl, internals.trailTexture, 32, 24)).toEqual(
    new Uint8Array(32 * 24 * 4)
  )
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('resetting particles clears the trail texture in place', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
  const texture = internals.trailTexture
  fillTrailTexture(gl, internals, [1, 1, 1, 1])

  visualiser.setVelocityImage(createVelocityImage(16, 16), true)

  expect(internals.trailTexture).toBe(texture)
  expect(readTexture(gl, texture, 16, 16)).toEqual(new Uint8Array(16 * 16 * 4))
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('fading decreases trail alpha in place and keeps its colour', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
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
  visualiser.destruct()
})

test('renderFrame renders without errors with substeps', async () => {
  const gl = createWebGl2Context()
  const [visualiser] = await createVisualiser(gl)
  visualiser.start()
  // The minimum time step is 1.25 s for this velocity field and size, so this
  // results in 8 substeps.
  visualiser.renderFrame(10)
  visualiser.renderCopy()
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('the velocity texture is uploaded once and shared', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)

  expect(internals.particlePropagator.velocityTexture).toBe(
    internals.velocityTexture
  )
  expect(internals.finalRenderer.velocityTexture).toBe(
    internals.velocityTexture
  )
  visualiser.destruct()
})

test('destruct deletes all textures and framebuffers', async () => {
  const gl = createWebGl2Context()
  const [visualiser, internals] = await createVisualiser(gl)
  const textures = [
    internals.velocityTexture,
    internals.finalRenderer.colormapTexture,
    internals.trailTexture
  ]
  const framebuffer = internals.fadeRenderer.framebuffer

  visualiser.destruct()

  for (const texture of textures) expect(gl.isTexture(texture)).toBe(false)
  expect(gl.isFramebuffer(framebuffer)).toBe(false)
})

test('MagnitudeColoredParticles blends without double-premultiplication and respects particleOverlayOpacity', async () => {
  const gl = createWebGl2Context()
  const visualiser = new StreamlineVisualiser(gl, 16, 16, 16, {
    style: StreamlineStyle.MagnitudeColoredParticles,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 2
  })
  const colormap = new Colormap(
    [0, 1],
    [
      { r: 0, g: 0, b: 255 },
      { r: 255, g: 0, b: 0 }
    ]
  )
  await visualiser.initialise(colormap)
  const velocityImage = VelocityImage.fromComponents(
    new Float32Array(16 * 16).fill(1),
    new Float32Array(16 * 16),
    16,
    16
  )
  visualiser.setVelocityImage(velocityImage, true)
  visualiser.start()

  const internals = visualiser as unknown as VisualiserInternals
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
  visualiser.destruct()
})

test('ParticlesOnly and MagnitudeColoredParticles early-out on empty trails and mask missing velocity', async () => {
  const gl = createWebGl2Context()
  const width = 16
  const height = 16
  const visualiser = new StreamlineVisualiser(gl, width, height, 16, {
    style: StreamlineStyle.ParticlesOnly,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 2,
    particleColor: '#3366cc',
    particleOverlayOpacity: 0.5
  })
  await visualiser.initialise(createColormap())

  // Left half missing (NaN), right half valid velocity (1, 0).
  const u = new Float32Array(width * height)
  const v = new Float32Array(width * height)
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = row * width + col
      if (col < width / 2) {
        u[i] = Number.NaN
        v[i] = Number.NaN
      } else {
        u[i] = 1
        v[i] = 0
      }
    }
  }
  visualiser.setVelocityImage(
    VelocityImage.fromComponents(u, v, width, height),
    true
  )
  visualiser.start()

  const internals = visualiser as unknown as VisualiserInternals
  const readPixel = (x: number, y: number): [number, number, number] => {
    const pixel = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
    return [pixel[0]!, pixel[1]!, pixel[2]!]
  }
  const renderOn = (bg: [number, number, number, number]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    gl.clearColor(...bg)
    gl.clear(gl.COLOR_BUFFER_BIT)
    visualiser.renderCopy()
  }

  // ParticlesOnly with empty trail texture leaves background untouched everywhere.
  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  renderOn([0, 1, 0, 1])
  expect(readPixel(width / 4, height / 2)).toEqual([0, 255, 0])
  expect(readPixel((3 * width) / 4, height / 2)).toEqual([0, 255, 0])

  // ParticlesOnly with full trail draws particleColor at particleOverlayOpacity
  // on valid cells only, and ignores the colormap.
  fillTrailTexture(gl, internals, [1, 1, 1, 1])
  renderOn([0, 0, 0, 1])
  expect(readPixel(width / 4, height / 2)).toEqual([0, 0, 0])
  const validParticle = readPixel((3 * width) / 4, height / 2)
  expect(Math.abs(validParticle[0] - Math.round(51 * 0.5))).toBeLessThanOrEqual(
    1
  )
  expect(
    Math.abs(validParticle[1] - Math.round(102 * 0.5))
  ).toBeLessThanOrEqual(1)
  expect(
    Math.abs(validParticle[2] - Math.round(204 * 0.5))
  ).toBeLessThanOrEqual(1)

  const redColormap = new Colormap(
    [0, 1],
    [
      { r: 255, g: 0, b: 0 },
      { r: 255, g: 0, b: 0 }
    ]
  )
  visualiser.setColorMap(redColormap)
  renderOn([0, 0, 0, 1])
  expect(readPixel((3 * width) / 4, height / 2)).toEqual(validParticle)

  // MagnitudeColoredParticles early-outs on empty trails and masks missing cells.
  await visualiser.updateOptions({
    style: StreamlineStyle.MagnitudeColoredParticles,
    particleOverlayOpacity: 1.0
  })
  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  renderOn([0, 1, 0, 1])
  expect(readPixel(width / 4, height / 2)).toEqual([0, 255, 0])
  expect(readPixel((3 * width) / 4, height / 2)).toEqual([0, 255, 0])

  fillTrailTexture(gl, internals, [1, 1, 1, 1])
  renderOn([0, 0, 0, 1])
  expect(readPixel(width / 4, height / 2)).toEqual([0, 0, 0])
  expect(readPixel((3 * width) / 4, height / 2)).toEqual([255, 0, 0])

  // Empty trails on a transparent canvas leave RGBA [0, 0, 0, 0] untouched.
  fillTrailTexture(gl, internals, [0, 0, 0, 0])
  renderOn([0, 0, 0, 0])
  const transparentPixel = new Uint8Array(4)
  gl.readPixels(
    (3 * width) / 4,
    height / 2,
    1,
    1,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    transparentPixel
  )
  expect(Array.from(transparentPixel)).toEqual([0, 0, 0, 0])

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('planar density heatmap and correction can be toggled independently', async () => {
  const gl = createWebGl2Context()
  const [v] = await createVisualiser(gl)
  v.start()
  for (const options of [
    { densityHeatmap: true },
    { adaptiveDensity: true },
    { densityHeatmap: false },
    { adaptiveDensity: false }
  ]) {
    await v.updateOptions(options)
    v.renderFrame(0.05)
    v.renderFrame(0.05)
    expect(gl.getError()).toBe(gl.NO_ERROR)
  }
  v.destruct()
})

test('planar inflow recycles exiting particles on the opposite edge without resetting ages', async () => {
  const gl = createWebGl2Context()
  const [v] = await createVisualiser(gl)
  const raw = new Uint8Array(16 * 16 * 4).fill(255)
  for (let i = 0; i < 256; i++) raw[4 * i + 1] = 0
  v.setVelocityImage(new VelocityImage(raw, 16, 16, 0, 0, 1, 1), true)
  await v.updateOptions({ inflowSeeding: true, boundaryOverlay: true })
  v.start()
  const p = (
    v as unknown as {
      particlePropagator: import('@/render/propagator').ParticlePropagator
    }
  ).particlePropagator
  const data = new Float32Array(64 * 4)
  for (let i = 0; i < 64; i++) data.set([0.999, i / 64, 0.1, 0], 4 * i)
  p.buffers.initialise(data, new Float32Array(64).fill(1))
  v.renderFrame(0.02)
  gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)
  const ages = new Float32Array(64)
  gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers.age)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)
  for (let i = 0; i < 64; i++) {
    expect(data[4 * i]!).toBeLessThan(-0.997)
    expect(data[4 * i]!).toBeGreaterThanOrEqual(-1)
    expect(ages[i]).toBeCloseTo(1.02)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('planar inflow fallback resets particle age when no valid inlet exists', async () => {
  const gl = createWebGl2Context()
  const [v] = await createVisualiser(gl)
  // Outflow on both west (u = -1) and east (u = +1), zero vertical flow.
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
  v.setVelocityImage(new VelocityImage(raw, 16, 16, -1, 0, 2, 0), true)
  await v.updateOptions({ inflowSeeding: true })
  v.start()
  const p = (
    v as unknown as {
      particlePropagator: import('@/render/propagator').ParticlePropagator
    }
  ).particlePropagator
  const data = new Float32Array(64 * 4)
  for (let i = 0; i < 64; i++) data.set([0.999, i / 64, 0.1, 0], 4 * i)
  p.buffers.initialise(data, new Float32Array(64).fill(1))
  v.renderFrame(0.02)
  const ages = new Float32Array(64)
  gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers.age)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)
  for (let i = 0; i < 64; i++) {
    expect(ages[i]).toBe(0)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('planar adaptive density favours the empty wet half, renders heatmap on renderFrame and renderCopy, and labels boundary overlay', async () => {
  const gl = createWebGl2Context()
  gl.canvas.width = 64
  gl.canvas.height = 64
  gl.viewport(0, 0, 64, 64)
  const n = 2048
  const v = new StreamlineVisualiser(gl, 64, 64, n, {
    style: StreamlineStyle.ParticlesOnly,
    particleSize: 2,
    speedFactor: 0.05,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 2,
    adaptiveDensity: true,
    densityHeatmap: true
  })
  await v.initialise(createColormap())
  // Eastward flow everywhere except the top quarter (rows 0..3), which is dry/missing.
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
  v.setVelocityImage(new VelocityImage(raw, 16, 16, -1, 0, 2, 0), true)
  v.start()
  const p = (
    v as unknown as {
      particlePropagator: import('@/render/propagator').ParticlePropagator
    }
  ).particlePropagator
  // Crowd all particles into the left wet half (x in [-0.95, -0.05], y in [-0.95, 0.45]).
  const data = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) {
    const x = -0.95 + 0.9 * ((i % 64) / 63)
    const y = -0.95 + 1.4 * (Math.floor(i / 64) / 31)
    data.set([x, y, 0.05, 0], 4 * i)
  }
  p.buffers.initialise(data, new Float32Array(n).fill(0.5))
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  v.renderFrame(0.05)

  const readPx = (x: number, y: number) => {
    const px = new Uint8Array(4)
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
    return Array.from(px)
  }
  // Empty right wet half must show blue heatmap on renderFrame and renderCopy.
  const rightPx = readPx(48, 24)
  expect(rightPx[2]!).toBeGreaterThan(rightPx[0]! + 40)

  gl.clear(gl.COLOR_BUFFER_BIT)
  v.renderCopy()
  const copyPx = readPx(48, 24)
  expect(copyPx[2]!).toBeGreaterThan(copyPx[0]! + 40)

  // Expire all particles: respawns should strongly favour the empty right wet half
  // and skip dry land in the top quarter (y > 0.5).
  p.buffers.initialise(data, new Float32Array(n).fill(10))
  v.renderFrame(0.02)
  const respawned = new Float32Array(n * 4)
  gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, respawned)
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

  // Verify planar boundary overlay labels west inflow green and east outflow red.
  await v.updateOptions({
    densityHeatmap: false,
    adaptiveDensity: false,
    boundaryOverlay: true
  })
  gl.clear(gl.COLOR_BUFFER_BIT)
  v.renderFrame(0.02)
  expect(readPx(1, 24).slice(0, 3)).toEqual([0, 224, 89])
  expect(readPx(62, 24).slice(0, 3)).toEqual([255, 31, 31])
  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
})

test('non-square numParticles renders the last active particle and skips trailing slots', async () => {
  const gl = createWebGl2Context()
  const width = 64
  const height = 64
  gl.canvas.width = width
  gl.canvas.height = height

  // numParticles = 6 allocates a 3x3 (9-slot) particle texture:
  // row-major active slots are 0..5 (last active slot 5 at texel (2, 1)),
  // trailing uninitialised slots are 6..8 at texels (0, 2), (1, 2), (2, 2).
  const numParticles = 6
  const allocated = 9
  const visualiser = new StreamlineVisualiser(gl, width, height, numParticles, {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 8,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 2,
    growthRate: 100
  })
  await visualiser.initialise(createColormap())

  const internals = visualiser as unknown as VisualiserInternals
  const data = new Float32Array(allocated * 4)
  const ages = new Float32Array(allocated).fill(1)
  // Leave active slots 0..4 dormant; place the last active particle (slot 5)
  // on the left half and sentinel particles in trailing slots 6..8 on the right half.
  data.set([-0.5, 0, 1, 0], 5 * 4)
  for (let i = numParticles; i < allocated; i++) {
    data.set([0.5, 0, 1, 0], i * 4)
  }
  internals.particlePropagator.buffers.initialise(data, ages)

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, width, height)
  gl.clearColor(0, 0, 0, 0)
  gl.clear(gl.COLOR_BUFFER_BIT)
  internals.particleRenderer.render(internals.particlePropagator.buffers, {
    scaleX: 1,
    scaleY: 1,
    offsetX: 0,
    offsetY: 0
  })

  const pixels = new Uint8Array(width * height * 4)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  const alphaAt = (x: number, y: number) => pixels[(y * width + x) * 4 + 3]!

  // Active slot 5 at clip (-0.5, 0) -> pixel (16, 32) must be rendered.
  expect(alphaAt(16, 32)).toBeGreaterThan(0)
  // Trailing slots 6..8 at clip (+0.5, 0) -> right half must stay empty.
  expect(alphaAt(48, 32)).toBe(0)
  let rightHalfMaxAlpha = 0
  for (let y = 0; y < height; y++) {
    for (let x = width / 2; x < width; x++) {
      rightHalfMaxAlpha = Math.max(rightHalfMaxAlpha, alphaAt(x, y))
    }
  }
  expect(rightHalfMaxAlpha).toBe(0)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('planar visualiser deletes all WebGLShaders after initialise', async () => {
  const gl = createWebGl2Context()
  const createdShaders: WebGLShader[] = []
  const origCreateShader = gl.createShader.bind(gl)
  vi.spyOn(gl, 'createShader').mockImplementation(type => {
    const shader = origCreateShader(type)
    if (shader) createdShaders.push(shader)
    return shader
  })

  const [visualiser] = await createVisualiser(gl)
  expect(createdShaders.length).toBeGreaterThan(0)
  for (const shader of createdShaders) {
    expect(gl.isShader(shader)).toBe(false)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('planar visualiser animates particles with purely westward and southward velocity', async () => {
  const gl = createWebGl2Context()
  const [visualiser] = await createVisualiser(gl)
  const u = new Float32Array(16 * 16).fill(-5)
  const v = new Float32Array(16 * 16).fill(-3)
  visualiser.setVelocityImage(VelocityImage.fromComponents(u, v, 16, 16), true)
  visualiser.start()

  const internals = visualiser as unknown as {
    dtMin: number
    particlePropagator: import('@/render/propagator').ParticlePropagator
  }
  expect(internals.dtMin).toBeGreaterThan(0)
  expect(Number.isFinite(internals.dtMin)).toBe(true)

  const data = new Float32Array(64 * 4)
  for (let i = 0; i < 64; i++) data.set([0.5, 0.5, -0.5, -0.3], 4 * i)
  internals.particlePropagator.buffers.initialise(
    data,
    new Float32Array(64).fill(0.5)
  )

  visualiser.renderFrame(0.1)

  const updated = new Float32Array(64 * 4)
  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, updated)
  for (let i = 0; i < 64; i++) {
    expect(updated[4 * i]!).toBeLessThan(0.5)
    expect(updated[4 * i + 1]!).toBeLessThan(0.5)
    expect(updated[4 * i + 2]!).toBeLessThan(0)
    expect(updated[4 * i + 3]!).toBeLessThan(0)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
  visualiser.destruct()
})

test('zero-velocity calm pixels produce finite particle positions without NaN', async () => {
  for (const speedExponent of [0, 1]) {
    const gl = createWebGl2Context()
    const visualiser = new StreamlineVisualiser(gl, 16, 16, 64, {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 0.1,
      speedExponent,
      fadeAmountPerSecond: 1,
      maxDisplacement: 1,
      maxAge: 2
    })
    await visualiser.initialise(createColormap())
    const u = new Float32Array(16 * 16).fill(0)
    const v = new Float32Array(16 * 16).fill(0)
    visualiser.setVelocityImage(
      VelocityImage.fromComponents(u, v, 16, 16),
      true
    )
    visualiser.start()

    const internals = visualiser as unknown as {
      dtMin: number
      particlePropagator: import('@/render/propagator').ParticlePropagator
    }
    expect(internals.dtMin).toBe(Infinity)

    const initialData = new Float32Array(64 * 4)
    for (let i = 0; i < 64; i++) {
      initialData.set([0.0, 0.0, 0.1, 0.0], 4 * i)
    }
    internals.particlePropagator.buffers.initialise(
      initialData,
      new Float32Array(64).fill(0.5)
    )

    visualiser.renderFrame(0.05)
    visualiser.renderFrame(0.05)

    const data = new Float32Array(64 * 4)
    const ages = new Float32Array(64)
    gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.data)
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)
    gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.age)
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)

    for (let i = 0; i < data.length; i++) {
      expect(Number.isFinite(data[i])).toBe(true)
    }
    for (let i = 0; i < ages.length; i++) {
      expect(Number.isFinite(ages[i])).toBe(true)
    }
    expect(gl.getError()).toBe(gl.NO_ERROR)
    visualiser.destruct()
  }
})

test('planar perimeter tree weights inflow across sides, caches builds, and cleans up on destruct', async () => {
  const gl = createWebGl2Context()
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

  const n = 512
  const v = new StreamlineVisualiser(gl, 64, 64, n, {
    style: StreamlineStyle.ParticlesOnly,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 1,
    maxDisplacement: 1,
    maxAge: 5,
    inflowSeeding: true
  })
  await v.initialise(createColormap())

  // 32x32 planar grid: row 0 is top (y = +1), row 31 is bottom (y = -1).
  // West edge (col 0): narrow 4-cell inlet at rows 14..17 with u = +1.0, missing elsewhere.
  // South edge (row 31): wide 16-cell inlet at cols 8..23 with v = +0.25, missing elsewhere.
  // Integrated flux: 4 * 1.0 = 4 vs 16 * 0.25 = 4 (50/50 split).
  const size = 32
  const u = new Float32Array(size * size).fill(0.5)
  const vy = new Float32Array(size * size).fill(0)
  for (let row = 0; row < size; row++) {
    if (row >= 14 && row < 18) {
      u[row * size] = 1.0
      u[row * size + 1] = 1.0
    } else {
      u[row * size] = NaN
      vy[row * size] = NaN
    }
  }
  for (let col = 0; col < size; col++) {
    if (col >= 8 && col < 24) {
      u[(size - 1) * size + col] = 0
      vy[(size - 1) * size + col] = 0.25
      u[(size - 2) * size + col] = 0
      vy[(size - 2) * size + col] = 0.25
    } else {
      u[(size - 1) * size + col] = NaN
      vy[(size - 1) * size + col] = NaN
    }
  }
  v.setVelocityImage(VelocityImage.fromComponents(u, vy, size, size), true)
  v.start()

  const internals = v as unknown as {
    particlePropagator: import('@/render/propagator').ParticlePropagator
    perimeterTree: { updateRow: (row: number, fn: () => void) => void }
  }
  const updateSpy = vi.spyOn(internals.perimeterTree, 'updateRow')

  const data = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) data.set([0.999, 0, 0.2, 0], 4 * i)
  internals.particlePropagator.buffers.initialise(
    data,
    new Float32Array(n).fill(1)
  )
  v.renderFrame(0.02)

  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.data)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, data)
  const ages = new Float32Array(n)
  gl.bindBuffer(gl.ARRAY_BUFFER, internals.particlePropagator.buffers.age)
  gl.getBufferSubData(gl.ARRAY_BUFFER, 0, ages)

  let west = 0
  let south = 0
  for (let i = 0; i < n; i++) {
    const x = data[4 * i]!
    const y = data[4 * i + 1]!
    expect(ages[i]).toBeCloseTo(1.02)
    if (x < -0.95) west++
    else if (y < -0.95) south++
  }
  expect(west + south).toBe(n)
  expect(west / n).toBeGreaterThan(0.3)
  expect(west / n).toBeLessThan(0.7)
  expect(south / n).toBeGreaterThan(0.3)
  expect(south / n).toBeLessThan(0.7)

  // Subsequent frames reuse cached perimeter tree.
  expect(updateSpy).toHaveBeenCalledTimes(1)
  v.renderFrame(0.02)
  v.renderFrame(0.02)
  expect(updateSpy).toHaveBeenCalledTimes(1)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  v.destruct()
  for (const t of textures) expect(gl.isTexture(t)).toBe(false)
  for (const f of framebuffers) expect(gl.isFramebuffer(f)).toBe(false)
  for (const vao of vaos) expect(gl.isVertexArray(vao)).toBe(false)
  for (const p of programs) expect(gl.isProgram(p)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})
