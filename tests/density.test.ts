import { expect, test, vi } from 'vite-plus/test'

import { DensityGrid } from '@/render/density'
import { bindTexture, createAndFillStaticBuffer } from '@/utils/shader-program'
import { VelocityImage } from '@/utils/velocity-image'
import { createWebGl2Context } from './utils'

interface DensityInternals {
  width: number
  height: number
  coverage: number
  targets: {
    area: { fbo: WebGLFramebuffer }
    rowSums: { fbo: WebGLFramebuffer }
    total: { fbo: WebGLFramebuffer }
  } | null
}

function createPatternVelocityImage(size: number): VelocityImage {
  // Asymmetric wet/dry mask varying across both rows and columns so any row/col
  // indexing bug in the 2-pass reduction changes the total sum.
  const raw = new Uint8Array(size * size * 4)
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const idx = 4 * (row * size + col)
      const wet =
        col < Math.floor(((row + 1) / size) * size * 0.85) &&
        (row % 3 !== 0 || col % 2 === 0)
      raw[idx] = wet ? 254 : 255
      raw[idx + 1] = wet ? 0 : 255
      raw[idx + 2] = 0
      raw[idx + 3] = wet ? 255 : 0
    }
  }
  return new VelocityImage(raw, size, size, -1, 0, 2, 0)
}

test('parallel 2-pass area reduction matches exact area grid sum on non-square and large grids', async () => {
  const gl = createWebGl2Context()
  const textures: WebGLTexture[] = []
  const framebuffers: WebGLFramebuffer[] = []
  const buffers: WebGLBuffer[] = []
  const vaos: WebGLVertexArrayObject[] = []
  const programs: WebGLProgram[] = []
  const shaders: WebGLShader[] = []
  const origTex = gl.createTexture.bind(gl)
  const origFbo = gl.createFramebuffer.bind(gl)
  const origBuf = gl.createBuffer.bind(gl)
  const origVao = gl.createVertexArray.bind(gl)
  const origProg = gl.createProgram.bind(gl)
  const origShader = gl.createShader.bind(gl)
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
  vi.spyOn(gl, 'createBuffer').mockImplementation(() => {
    const b = origBuf()
    if (b) buffers.push(b)
    return b
  })
  vi.spyOn(gl, 'createVertexArray').mockImplementation(() => {
    const v = origVao()
    if (v) vaos.push(v)
    return v
  })
  vi.spyOn(gl, 'createProgram').mockImplementation(() => {
    const p = origProg()
    if (p) programs.push(p)
    return p
  })
  vi.spyOn(gl, 'createShader').mockImplementation(type => {
    const s = origShader(type)
    if (s) shaders.push(s)
    return s
  })

  const density = new DensityGrid(gl, false)
  await density.initialise()
  // All shaders must be deleted immediately after linking.
  for (const s of shaders) expect(gl.isShader(s)).toBe(false)

  const velocityImage = createPatternVelocityImage(32)
  const velocityTexture = velocityImage.toTexture(gl, false)
  const particleBuffer = createAndFillStaticBuffer(gl, new Float32Array(4 * 16))
  const count = density.planar!
  const internals = density as unknown as DensityInternals

  const cases = [
    // Wide non-square grid (width > height)
    { w: 512, h: 128, n: 6000 },
    // Tall non-square grid (height > width)
    { w: 128, h: 512, n: 6000 },
    // Large grid whose packed sum exceeds 65,536 (exercises 3rd byte)
    { w: 256, h: 256, n: 200000 }
  ]

  let checkedLargeSum = false
  for (const { w, h, n } of cases) {
    density.reset()
    const updated = density.update(
      0.05,
      w,
      h,
      n,
      particleBuffer,
      count,
      p => {
        bindTexture(p, 'u_velocity_values', 0, velocityTexture)
        gl.uniform4f(
          p.getUniformLocation('u_decode'),
          velocityImage.uScale,
          velocityImage.vScale,
          velocityImage.uOffset,
          velocityImage.vOffset
        )
      },
      () => gl.drawArrays(gl.POINTS, 0, 16)
    )
    expect(updated).toBe(true)
    const { width, height, targets } = internals
    expect(targets).not.toBeNull()
    if (w > h) expect(width).toBeGreaterThan(height)
    if (h > w) expect(height).toBeGreaterThan(width)

    const areaBytes = new Uint8Array(width * height * 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets!.area.fbo)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, areaBytes)
    let expectedSum = 0
    for (let i = 0; i < width * height; i++) {
      expectedSum += areaBytes[4 * i + 1]!
    }

    const totalBytes = new Uint8Array(4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets!.total.fbo)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, totalBytes)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const actualSum =
      totalBytes[0]! + 256 * totalBytes[1]! + 65536 * totalBytes[2]!

    expect(expectedSum).toBeGreaterThan(0)
    expect(actualSum).toBe(expectedSum)
    if (actualSum > 65536) checkedLargeSum = true
  }
  expect(checkedLargeSum).toBe(true)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  density.destruct()
  gl.deleteTexture(velocityTexture)
  gl.deleteBuffer(particleBuffer)
  for (const t of textures) expect(gl.isTexture(t)).toBe(false)
  for (const f of framebuffers) expect(gl.isFramebuffer(f)).toBe(false)
  for (const b of buffers) expect(gl.isBuffer(b)).toBe(false)
  for (const v of vaos) expect(gl.isVertexArray(v)).toBe(false)
  for (const p of programs) expect(gl.isProgram(p)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('DensityGrid reuses a single persistent 4-byte PBO across coverage measurements', async () => {
  const gl = createWebGl2Context()
  const density = new DensityGrid(gl, false)
  await density.initialise()

  const velocityImage = createPatternVelocityImage(16)
  const velocityTexture = velocityImage.toTexture(gl, false)
  const particleBuffer = createAndFillStaticBuffer(gl, new Float32Array(4 * 16))
  const count = density.planar!

  const createdPBOs: WebGLBuffer[] = []
  const origCreateBuffer = gl.createBuffer.bind(gl)
  const createBufferSpy = vi.spyOn(gl, 'createBuffer').mockImplementation(() => {
    const buffer = origCreateBuffer()
    if (buffer) createdPBOs.push(buffer)
    return buffer
  })
  const deleteBufferSpy = vi.spyOn(gl, 'deleteBuffer')

  const runUpdate = () =>
    density.update(
      0.05,
      128,
      128,
      1920,
      particleBuffer,
      count,
      p => {
        bindTexture(p, 'u_velocity_values', 0, velocityTexture)
        gl.uniform4f(
          p.getUniformLocation('u_decode'),
          velocityImage.uScale,
          velocityImage.vScale,
          velocityImage.uOffset,
          velocityImage.vOffset
        )
      },
      () => gl.drawArrays(gl.POINTS, 0, 16)
    )

  const internals = density as unknown as DensityInternals
  expect(internals.coverage).toBe(1)

  // First measurement allocates the persistent 4-byte PBO once.
  runUpdate()
  expect(createBufferSpy).toHaveBeenCalledTimes(1)
  expect(deleteBufferSpy).not.toHaveBeenCalled()

  // Compute expected wet fraction directly from the area render target.
  const { width, height, targets } = internals
  const areaBytes = new Uint8Array(width * height * 4)
  gl.bindFramebuffer(gl.FRAMEBUFFER, targets!.area.fbo)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, areaBytes)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  let expectedSum = 0
  for (let i = 0; i < width * height; i++) expectedSum += areaBytes[4 * i + 1]!
  const expectedCoverage = expectedSum / (255 * width * height)
  expect(expectedCoverage).toBeGreaterThan(0)
  expect(expectedCoverage).toBeLessThan(0.8)

  // Wait for the WebGLSync fence to signal across browser turns and poll
  // coverage; verify coverage updates from 1 to the measured wet fraction.
  gl.finish()
  for (let frame = 0; frame < 30 && internals.coverage === 1; frame++) {
    await new Promise(resolve => requestAnimationFrame(resolve))
    runUpdate()
  }
  expect(internals.coverage).toBeCloseTo(expectedCoverage, 4)
  expect(createBufferSpy).toHaveBeenCalledTimes(1)
  expect(deleteBufferSpy).not.toHaveBeenCalled()

  // Multiple resets (both after polling and while a sync fence is pending) must
  // keep reusing the same PBO without allocating or deleting buffers.
  for (let i = 0; i < 4; i++) {
    density.reset()
    runUpdate()
  }
  expect(createBufferSpy).toHaveBeenCalledTimes(1)
  expect(deleteBufferSpy).not.toHaveBeenCalled()

  // destruct() deletes the persistent PBO cleanly.
  density.destruct()
  expect(createdPBOs).toHaveLength(1)
  expect(gl.isBuffer(createdPBOs[0]!)).toBe(false)

  gl.deleteTexture(velocityTexture)
  gl.deleteBuffer(particleBuffer)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})
