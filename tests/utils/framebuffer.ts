import type { StreamlineVisualiser } from '@/visualiser'
import type { VisualiserInternals } from './visualiser'

export type Color = [
  red: number,
  green: number,
  blue: number,
  alpha: number
]

export type Pixel = [
  red: number,
  green: number,
  blue: number,
  alpha: number
]

export function attachedTexture(
  gl: WebGL2RenderingContext,
  framebuffer: WebGLFramebuffer
): WebGLTexture | null {
  const previousFramebuffer = gl.getParameter(
    gl.FRAMEBUFFER_BINDING
  ) as WebGLFramebuffer | null

  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)

    return gl.getFramebufferAttachmentParameter(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME
    ) as WebGLTexture | null
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
  }
}

export function clearFramebuffer(
  gl: WebGL2RenderingContext,
  framebuffer: WebGLFramebuffer | null,
  color: Color
): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.clearColor(...color)
  gl.clear(gl.COLOR_BUFFER_BIT)
}

export function fillTrailTexture(
  gl: WebGL2RenderingContext,
  internals: VisualiserInternals,
  color: Color
): void {
  const previousFramebuffer = gl.getParameter(
    gl.FRAMEBUFFER_BINDING
  ) as WebGLFramebuffer | null

  try {
    clearFramebuffer(
      gl,
      internals.fadeRenderer.framebuffer,
      color
    )
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
  }
}

export function readPixel(
  gl: WebGL2RenderingContext,
  x: number,
  y: number
): Pixel {
  const pixel = new Uint8Array(4)

  gl.readPixels(
    x,
    y,
    1,
    1,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixel
  )

  return [
    pixel[0]!,
    pixel[1]!,
    pixel[2]!,
    pixel[3]!
  ]
}

export function renderOn(
  gl: WebGL2RenderingContext,
  visualiser: StreamlineVisualiser,
  width: number,
  height: number,
  background: Color
): void {
  gl.viewport(0, 0, width, height)

  clearFramebuffer(gl, null, background)

  visualiser.renderCopy()
}