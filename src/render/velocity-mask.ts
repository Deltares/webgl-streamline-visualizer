import type { ShaderProgram } from '../utils/shader-program'
import { createTexture } from '../utils/textures'
import type { VelocityImage } from '../utils/velocity-image'

type Rectangle = [number, number, number, number]
type ColorMask = [boolean, boolean, boolean, boolean]

/**
 * Prepares velocity images for hardware-filtered planar sampling on the GPU.
 *
 * The raw bytes are uploaded unchanged. One full-screen pass then writes the
 * same R, G and coverage as `VelocityImage.toPlanarTexture()`, without scanning
 * the pixels on the main thread. Textures are reused for images of equal size.
 */
export class VelocityMask {
  private raw: WebGLTexture | null = null
  private texture: WebGLTexture | null = null
  private framebuffer: WebGLFramebuffer | null = null
  private width = 0
  private height = 0
  private readonly vertexArray: WebGLVertexArrayObject

  constructor(private readonly program: ShaderProgram) {
    this.vertexArray = program.gl.createVertexArray()
  }

  /** Returns a texture owned by this object, valid until the next call. */
  update(image: VelocityImage): WebGLTexture {
    const { gl } = this.program
    const { width, height } = image

    // This may run outside a MapLibre render callback, so MapLibre does not
    // expect any state to change. Query before uploading, so that a query that
    // has to wait for the GPU process does not wait for the upload too.
    const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING)
    const viewport: Rectangle = gl.getParameter(gl.VIEWPORT)
    const colorMask: ColorMask = gl.getParameter(gl.COLOR_WRITEMASK)
    const vertexArray = gl.getParameter(gl.VERTEX_ARRAY_BINDING)
    const program = gl.getParameter(gl.CURRENT_PROGRAM)
    const texture = gl.getParameter(gl.TEXTURE_BINDING_2D)
    const enabled = [
      gl.BLEND,
      gl.SCISSOR_TEST,
      gl.CULL_FACE,
      gl.RASTERIZER_DISCARD
    ].filter(capability => gl.isEnabled(capability))

    const raw = image.toTexture(gl, false, this.raw)
    if (width !== this.width || height !== this.height) {
      this.release()
      this.texture = createTexture(gl, gl.LINEAR, null, width, height)
      this.framebuffer = gl.createFramebuffer()
      this.width = width
      this.height = height
    } else if (raw !== this.raw) {
      // Same size, but RGB instead of RGBA or the other way round.
      gl.deleteTexture(this.raw)
    }
    this.raw = raw

    // Leave the read framebuffer alone.
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.framebuffer)
    gl.framebufferTexture2D(
      gl.DRAW_FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      this.texture,
      0
    )
    enabled.forEach(capability => gl.disable(capability))
    gl.colorMask(true, true, true, true)
    gl.viewport(0, 0, width, height)
    gl.bindVertexArray(this.vertexArray)
    this.program.use()
    // Sample from the active unit.
    gl.uniform1i(
      this.program.getUniformLocation('u_raw'),
      gl.getParameter(gl.ACTIVE_TEXTURE) - gl.TEXTURE0
    )
    gl.bindTexture(gl.TEXTURE_2D, raw)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // Skip a texture that this update has replaced.
    gl.bindTexture(gl.TEXTURE_2D, gl.isTexture(texture) ? texture : null)
    gl.useProgram(program)
    gl.bindVertexArray(vertexArray)
    gl.viewport(...viewport)
    gl.colorMask(...colorMask)
    enabled.forEach(capability => gl.enable(capability))
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer)
    return this.texture!
  }

  /** Frees the textures, e.g. when a caller-owned texture replaces them. */
  release(): void {
    const { gl } = this.program
    // An attached texture keeps its storage as long as the framebuffer exists.
    gl.deleteFramebuffer(this.framebuffer)
    gl.deleteTexture(this.texture)
    gl.deleteTexture(this.raw)
    this.raw = null
    this.width = 0
  }

  destruct(): void {
    this.release()
    this.program.gl.deleteVertexArray(this.vertexArray)
    this.program.destruct()
  }
}
