import { blendCanvas } from './canvas-blend'
import { ShaderProgram, bindTexture } from '../utils/shader-program'
import type { BoundingBoxScaling } from './final'
import type { ParticleBuffers } from './propagator'

export interface ParticleRendererOptions {
  width: number
  height: number
  numParticles: number
  particleSize: number
  particleTexture: WebGLTexture
  isSpriteRenderer: boolean
  maxAge: number
  growthRate: number
  doRotateParticles: boolean
  /** Draw the segments of the last step instead of stamps at the positions. */
  doDrawSegments: boolean
}

export class ParticleRenderer {
  public particleSize: number
  public maxAge: number
  public growthRate: number

  private readonly program: ShaderProgram
  private width: number
  private height: number
  private numParticles: number
  private particleTexture: WebGLTexture
  private readonly isSpriteRenderer: boolean
  private doRotateParticles: boolean
  public doDrawSegments: boolean

  constructor(program: ShaderProgram, options: ParticleRendererOptions) {
    this.program = program

    this.width = options.width
    this.height = options.height
    this.numParticles = options.numParticles
    this.particleSize = options.particleSize
    this.particleTexture = options.particleTexture

    this.maxAge = options.maxAge
    this.growthRate = options.growthRate

    this.isSpriteRenderer = options.isSpriteRenderer
    this.doRotateParticles = options.doRotateParticles
    this.doDrawSegments = options.doDrawSegments
  }

  destruct(doDeleteSharedResources: boolean = false): void {
    const gl = this.program.gl
    gl.deleteTexture(this.particleTexture)
    // The shader program is shared between the particle and sprite renderers.
    if (doDeleteSharedResources) {
      this.program.destruct()
    }
  }

  setDimensions(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  setNumParticles(numParticles: number): void {
    this.numParticles = numParticles
  }

  setMaxAge(maxAge: number): void {
    this.maxAge = maxAge
  }

  setParticleTexture(texture: WebGLTexture): void {
    if (texture !== this.particleTexture) {
      this.program.gl.deleteTexture(this.particleTexture)
    }
    this.particleTexture = texture
  }

  setDoRotateParticles(doRotateParticles: boolean): void {
    this.doRotateParticles = doRotateParticles
  }

  render(particleBuffers: ParticleBuffers, scaling?: BoundingBoxScaling, firstStep = true, applyBlend = blendCanvas): void {
    if (this.isSpriteRenderer && scaling === undefined) {
      throw new Error(
        'Must specify bounding box scaling when rendering sprites.'
      )
    }

    const gl = this.program.gl
    this.program.use()

    gl.enable(gl.BLEND)
    if (this.isSpriteRenderer) {
      gl.blendEquation(gl.FUNC_ADD)
      applyBlend(gl)

    } else {
      // Keep the maximum of the trails and the particles, so that overlapping
      // particles and segments have the same colour as a single one.
      gl.blendEquation(gl.MAX)
    }

    gl.bindVertexArray(particleBuffers.renderVertexArray)

    if (firstStep) {
      bindTexture(this.program, 'u_particle_texture', 5, this.particleTexture)
      this.bindUniforms(scaling)
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.numParticles)
    if (!this.isSpriteRenderer) {
      // blendCanvas relies on this: an opaque canvas stays opaque.
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX)
    }

    gl.bindVertexArray(null)
    gl.disable(gl.BLEND)
  }

  private bindUniforms(scaling?: BoundingBoxScaling): void {
    const gl = this.program.gl

    // Properties of the texture used to render the particle sprites; rescale
    // particle size to clip coordinates. Also take into account display
    // scaling so particles are not tiny on UHD-screens...
    const scalingFactor = globalThis.devicePixelRatio ?? 1
    const particleSizeClipCoords =
      (this.particleSize * scalingFactor) / this.width
    gl.uniform1f(
      this.program.getUniformLocation('u_particle_size'),
      particleSizeClipCoords
    )
    gl.uniform1f(
      this.program.getUniformLocation('u_aspect_ratio'),
      this.width / this.height
    )
    gl.uniform1i(
      this.program.getUniformLocation('u_do_rotate_particles'),
      this.doRotateParticles ? 1 : 0
    )
    gl.uniform1i(
      this.program.getUniformLocation('u_draw_segments'),
      this.doDrawSegments ? 1 : 0
    )

    // Scaling parameters for the bounding box.
    gl.uniform2f(
      this.program.getUniformLocation('u_bbox_scale'),
      scaling?.scaleX ?? 1.0,
      scaling?.scaleY ?? 1.0
    )
    gl.uniform2f(
      this.program.getUniformLocation('u_bbox_offset'),
      scaling?.offsetX ?? 0.0,
      scaling?.offsetY ?? 0.0
    )

    gl.uniform1f(this.program.getUniformLocation('u_max_age'), this.maxAge)
    gl.uniform1f(
      this.program.getUniformLocation('u_growth_rate'),
      this.growthRate
    )
  }
}
