import type { ShaderProgram } from '../utils/shader-program'
import { createTexture } from '../utils/textures'
import type { VelocityImage } from '../utils/velocity-image'

type Rectangle = [number, number, number, number]
type ColorMask = [boolean, boolean, boolean, boolean]

interface MaskSlot {
  raw: WebGLTexture | null
  texture: WebGLTexture | null
  framebuffer: WebGLFramebuffer | null
  width: number
  height: number
}

const newSlot = (): MaskSlot => ({
  raw: null,
  texture: null,
  framebuffer: null,
  width: 0,
  height: 0
})

/**
 * Prepares velocity images for hardware-filtered planar sampling on the GPU.
 *
 * The raw bytes are uploaded unchanged. One full-screen pass then writes the
 * same R, G and coverage as `VelocityImage.toPlanarTexture()`, without scanning
 * the pixels on the main thread. Textures are reused for images of equal size.
 * Supports two independent slots for GPU time interpolation; slot 1 allocates
 * nothing in single-field mode.
 */
export class VelocityMask {
  private readonly slots: [MaskSlot, MaskSlot] = [newSlot(), newSlot()]
  private readonly vertexArray: WebGLVertexArrayObject

  constructor(private readonly program: ShaderProgram) {
    this.vertexArray = program.gl.createVertexArray()
  }

  /** Returns the current texture of a slot, or null if none is allocated. */
  textureOf(slot: 0 | 1): WebGLTexture | null {
    return this.slots[slot].texture
  }

  /** Swaps slots 0 and 1 without uploading or copying textures. */
  swap(): void {
    ;[this.slots[0], this.slots[1]] = [this.slots[1], this.slots[0]]
  }

  /** Returns a texture owned by this object, valid until the next call for this slot. */
  update(image: VelocityImage, slotIndex: 0 | 1 = 0): WebGLTexture {
    const { gl } = this.program
    const { width, height } = image
    const slot = this.slots[slotIndex]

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

    const raw = image.toTexture(gl, false, slot.raw)
    if (width !== slot.width || height !== slot.height) {
      this.releaseSlot(slot, raw)
      slot.texture = createTexture(gl, gl.LINEAR, null, width, height)
      slot.framebuffer = gl.createFramebuffer()
      slot.width = width
      slot.height = height
    } else if (raw !== slot.raw) {
      // Same size, but RGB instead of RGBA or the other way round.
      gl.deleteTexture(slot.raw)
    }
    slot.raw = raw

    // Leave the read framebuffer alone.
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, slot.framebuffer)
    gl.framebufferTexture2D(
      gl.DRAW_FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      slot.texture,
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
    return slot.texture!
  }

  /** Frees one slot's textures, or both slots when omitted. */
  release(slotIndex?: 0 | 1): void {
    const targets = slotIndex === undefined ? this.slots : [this.slots[slotIndex]]
    for (const slot of targets) this.releaseSlot(slot)
  }

  destruct(): void {
    this.release()
    this.program.gl.deleteVertexArray(this.vertexArray)
    this.program.destruct()
  }

  private releaseSlot(slot: MaskSlot, keepRaw?: WebGLTexture | null): void {
    const { gl } = this.program
    // An attached texture keeps its storage as long as the framebuffer exists.
    gl.deleteFramebuffer(slot.framebuffer)
    gl.deleteTexture(slot.texture)
    if (slot.raw !== keepRaw) gl.deleteTexture(slot.raw)
    slot.framebuffer = null
    slot.texture = null
    slot.raw = null
    slot.width = 0
    slot.height = 0
  }
}
