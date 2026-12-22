import {
  ShaderProgram,
  bindAttribute,
  createAndFillStaticBuffer
} from '../utils/shader-program'
import { createTexture } from '../utils/textures'
import {
  TrailParticleShape,
  type ParticleAppearanceOptions
} from '../utils/particle-texture'

export function validateTrailScale(scale: number | 'auto' = 1): void {
  if (scale === 'auto') return
  if (!(scale > 0 && scale <= 1) || !Number.isFinite(scale)) {
    throw new RangeError("trailResolutionScale must be 'auto', or greater than 0 and at most 1.")
  }
}

export function validateMaxDisplacement(maxDisplacement = 1): void {
  if (!(maxDisplacement > 0)) {
    throw new RangeError('maxDisplacement must be positive.')
  }
}

/**
 * Returns one trail texel per CSS pixel, or more if the particles would
 * otherwise be less than two texels wide. Never exceeds the device resolution.
 */
function automaticTrailScale(options: ParticleAppearanceOptions): number {
  const { shape, aspectRatio = 1 } = options.trailParticleOptions ?? {}
  // Both visualisers draw a particle half its size wide, in CSS pixels. A
  // rectangle is narrower than that along its short side.
  const narrowing =
    shape === TrailParticleShape.Rectangle ? Math.min(aspectRatio, 1 / aspectRatio) : 1
  const width = 0.5 * options.particleSize * narrowing
  return Math.min(1, Math.max(1, 2 / width) / (globalThis.devicePixelRatio ?? 1))
}

/** Returns the size of the trail texture for a drawing buffer size. */
export function trailSize(
  width: number,
  height: number,
  options: ParticleAppearanceOptions & { trailResolutionScale?: number | 'auto' }
) {
  const scale = options.trailResolutionScale === 'auto'
    ? automaticTrailScale(options)
    : options.trailResolutionScale ?? 1
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  }
}

interface TrailSize {
  width: number
  height: number
}

/**
 * Returns the trail texture for a new size, replacing the current one only if
 * it does not fit, because a new texture loses the trails. This only allocates
 * storage; attaching the texture to a FadeRenderer clears it.
 */
export function resizeTrailTexture(
  gl: WebGL2RenderingContext,
  texture: WebGLTexture | null,
  current: TrailSize,
  next: TrailSize
): WebGLTexture {
  if (texture && current.width === next.width && current.height === next.height) {
    return texture
  }
  gl.deleteTexture(texture)
  return createTexture(gl, gl.LINEAR, null, next.width, next.height)
}

/**
 * Fades the particle trail texture in place.
 *
 * The trail texture is attached to this renderer's framebuffer. Fading draws a
 * full-screen quad that subtracts the fade amount from the alpha channel
 * through blending, so the trail texture does not need to be read in a shader
 * and no second texture is required.
 */
export class FadeRenderer {
  private readonly program: ShaderProgram
  private positionBuffer: WebGLBuffer | null
  private vertexArray: WebGLVertexArrayObject | null
  private readonly framebuffer: WebGLFramebuffer

  constructor(program: ShaderProgram) {
    this.program = program

    this.positionBuffer = null
    this.vertexArray = null
    this.framebuffer = this.program.gl.createFramebuffer()
  }

  initialise(): void {
    const gl = this.program.gl
    const vertexArray = gl.createVertexArray()
    if (vertexArray === null) {
      throw new Error('Failed to create vertex array.')
    }
    gl.bindVertexArray(vertexArray)

    // Full-screen quad, drawn as a triangle strip.
    const positions = new Float32Array([1, 1, -1, 1, 1, -1, -1, -1])
    const positionBuffer = createAndFillStaticBuffer(gl, positions)
    bindAttribute(
      gl,
      positionBuffer,
      this.program.getAttributeLocation('a_position'),
      2
    )

    gl.bindVertexArray(null)

    this.positionBuffer = positionBuffer
    this.vertexArray = vertexArray
  }

  destruct(): void {
    const gl = this.program.gl
    gl.deleteBuffer(this.positionBuffer)
    gl.deleteVertexArray(this.vertexArray)
    gl.deleteFramebuffer(this.framebuffer)
    this.program.destruct()
  }

  setTrailTexture(trailTexture: WebGLTexture): void {
    const gl = this.program.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      trailTexture,
      0
    )
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    // The texture's storage is uninitialised, so clear it.
    this.clear()
  }

  clear(): void {
    const gl = this.program.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer)
    gl.clearColor(0.0, 0.0, 0.0, 0.0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  /**
   * Fades the trail texture by the specified alpha amount.
   *
   * This leaves the trail texture's framebuffer bound, so particles can be
   * rendered into it afterwards.
   */
  render(fadeAmount: number): void {
    const gl = this.program.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer)
    if (fadeAmount <= 0) return

    this.program.use()
    gl.bindVertexArray(this.vertexArray)
    gl.uniform1f(this.program.getUniformLocation('u_fade_amount'), fadeAmount)

    // Compute destination - source: colour is unchanged since the source
    // colour is zero, alpha is decreased by the fade amount and clamped to 0.
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT)
    gl.blendFunc(gl.ONE, gl.ONE)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    gl.blendEquation(gl.FUNC_ADD)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }
}
