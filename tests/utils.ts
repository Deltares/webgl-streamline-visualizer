import { expect } from 'vitest'

export function createWebGl2Context(): WebGL2RenderingContext {
  const canvas = new OffscreenCanvas(100, 100)
  const gl = canvas.getContext('webgl2')
  if (!gl) {
    throw new Error('Failed to create WebGL2 context.')
  }

  return gl
}

export function readTexture(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture,
  width: number,
  height: number
): Uint8Array {
  const framebuffer = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0
  )
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
    throw new Error('Test texture framebuffer is incomplete.')
  }
  const pixels = new Uint8Array(width * height * 4)
  gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.deleteFramebuffer(framebuffer)
  return pixels
}

/**
 * Verifies that a MagnitudeColoredParticles composite with red (255, 0, 0)
 * magnitude colour and half-faded (128/255) trail alpha blends with straight
 * alpha (no double-premultiplication darkening) and respects
 * `particleOverlayOpacity` across default (1.0), 0.5, and 0.
 */
export async function assertMagnitudeColoredParticleBlending(params: {
  gl: WebGL2RenderingContext
  width: number
  height: number
  drawComposite: () => void
  setOpacity: (opacity: number) => Promise<void>
}): Promise<void> {
  const { gl, width, height, drawComposite, setOpacity } = params
  const renderOnBackground = (bg: [number, number, number, number]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, width, height)
    gl.clearColor(...bg)
    gl.clear(gl.COLOR_BUFFER_BIT)
    drawComposite()
    const pixel = new Uint8Array(4)
    gl.readPixels(
      width / 2,
      height / 2,
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixel
    )
    return Array.from(pixel.subarray(0, 3))
  }

  // With default opacity (1.0) and trail alpha 128/255 (~0.502), straight-alpha
  // blending of red (255, 0, 0) onto white yields ~(255, 127, 127), not
  // double-premultiplied ~(191, 127, 127).
  const onWhiteFull = renderOnBackground([1, 1, 1, 1])
  expect(Math.abs(onWhiteFull[0]! - 255)).toBeLessThanOrEqual(1)
  expect(Math.abs(onWhiteFull[1]! - 127)).toBeLessThanOrEqual(1)
  expect(Math.abs(onWhiteFull[2]! - 127)).toBeLessThanOrEqual(1)

  // Blending onto black yields linear a * 255 (~128), not a^2 * 255 (~64).
  const onBlackFull = renderOnBackground([0, 0, 0, 1])
  expect(Math.abs(onBlackFull[0]! - 128)).toBeLessThanOrEqual(1)
  expect(onBlackFull[1]).toBe(0)
  expect(onBlackFull[2]).toBe(0)

  // particleOverlayOpacity = 0.5 halves the effective alpha (~0.251).
  await setOpacity(0.5)
  const onWhiteHalf = renderOnBackground([1, 1, 1, 1])
  expect(Math.abs(onWhiteHalf[0]! - 255)).toBeLessThanOrEqual(1)
  expect(Math.abs(onWhiteHalf[1]! - 191)).toBeLessThanOrEqual(1)
  expect(Math.abs(onWhiteHalf[2]! - 191)).toBeLessThanOrEqual(1)

  const onBlackHalf = renderOnBackground([0, 0, 0, 1])
  expect(Math.abs(onBlackHalf[0]! - 64)).toBeLessThanOrEqual(1)
  expect(onBlackHalf[1]).toBe(0)
  expect(onBlackHalf[2]).toBe(0)

  // particleOverlayOpacity = 0 leaves the background untouched.
  await setOpacity(0)
  expect(renderOnBackground([1, 1, 1, 1])).toEqual([255, 255, 255])
}
