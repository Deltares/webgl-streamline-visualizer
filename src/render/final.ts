import { blendCanvas } from './canvas-blend'
import { PlanarVelocityBinding } from './planar-blend'
import type { Colormap } from '../utils/colormap'
import { createRectangleVertexArray } from '../utils/geometry'
import { ShaderProgram, bindTexture } from '../utils/shader-program'
import type { PlanarVelocityEncoding } from '../utils/velocity-image'

export interface BoundingBoxScaling {
  scaleX: number
  scaleY: number
  offsetX: number
  offsetY: number
}

export enum StreamlineStyle {
  LightParticlesOnMagnitude = 0,
  DarkParticlesOnMagnitude = 1,
  MagnitudeColoredParticles = 2,
  ColoredParticles = 3,
  /**
   * Particles in their own colour (`particleColor`) on a transparent
   * background, for maps that already draw the velocity magnitude.
   */
  ParticlesOnly = 4
}

export class FinalRenderer {
  private static readonly NUM_SEGMENTS_COLORMAP = 64

  public boundaryOverlay = false
  public style: StreamlineStyle
  public particleOverlayOpacity: number
  /** RGB in 0..1, for StreamlineStyle.ParticlesOnly. */
  public particleColor: [number, number, number] = [0, 0, 0]

  private readonly program: ShaderProgram
  private readonly velocity: PlanarVelocityBinding
  private positionBuffer: WebGLBuffer | null
  private texCoordBuffer: WebGLBuffer | null
  private vertexArray: WebGLVertexArrayObject | null
  private colormap: Colormap
  private colormapTexture: WebGLTexture | null

  constructor(
    program: ShaderProgram,
    style: StreamlineStyle,
    colormap: Colormap,
    particleOverlayOpacity: number = 1.0,
    createBlendedProgram?: () => ShaderProgram
  ) {
    this.program = program
    this.velocity = new PlanarVelocityBinding(createBlendedProgram)
    this.style = style
    this.particleOverlayOpacity = particleOverlayOpacity
    this.positionBuffer = null
    this.texCoordBuffer = null
    this.vertexArray = null
    this.colormap = colormap
    this.colormapTexture = null
  }

  initialise(): void {
    const gl = this.program.gl
    // In the final renderer, we need both a flipped and an unflipped vertical
    // texture coordinate. We need the flipped coordinate to obtain the velocity
    // field (which is loaded as an image), and the unflipped to coordinate to
    // render the particle texture (which is unflipped because it was rendered
    // in a framebuffer).
    const doFlipV = false
    const [positionBuffer, texCoordBuffer, vertexArray] =
      createRectangleVertexArray(
        this.program,
        { xMin: -1.0, xMax: 1.0, yMin: -1.0, yMax: 1.0 },
        doFlipV,
        'a_position',
        'a_tex_coord'
      )
    this.positionBuffer = positionBuffer
    this.texCoordBuffer = texCoordBuffer
    this.vertexArray = vertexArray

    this.colormapTexture = this.colormap.toTexture(
      gl,
      FinalRenderer.NUM_SEGMENTS_COLORMAP
    )
  }

  destruct(): void {
    const gl = this.program.gl
    gl.deleteBuffer(this.positionBuffer)
    gl.deleteBuffer(this.texCoordBuffer)
    gl.deleteVertexArray(this.vertexArray)
    gl.deleteTexture(this.colormapTexture)
    this.velocity.destruct()
    this.program.destruct()
  }

  render(particleTexture: WebGLTexture, scaling: BoundingBoxScaling, applyBlend = blendCanvas): void {
    const program = this.velocity.activeProgram(this.program)
    const gl = program.gl
    program.use()

    gl.bindVertexArray(this.vertexArray)

    this.bindUniforms(program, scaling)
    this.bindTextures(program, particleTexture)

    // Make sure no framebuffer is bound so we render to the canvas.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    // Make sure that we blend with any previous renders on the frame buffer
    // appropriately.
    gl.enable(gl.BLEND)
    applyBlend(gl)

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  get velocityTexture(): WebGLTexture | null {
    return this.velocity.texture
  }

  /**
   * Sets the velocity image and its texture; the texture is owned by the
   * caller, which is responsible for deleting it.
   */
  setVelocityImage(
    velocityImage: PlanarVelocityEncoding,
    velocityTexture: WebGLTexture
  ) {
    this.velocity.setSingle(velocityImage, velocityTexture)
  }

  /** Compiles and links the blended final shader if not already ready. */
  prepareBlended(): void {
    this.velocity.prepareBlended()
  }

  /** Returns the blended final program, creating it without linking if needed. */
  ensureBlendedProgram(): ShaderProgram {
    return this.velocity.ensureBlendedProgram()
  }

  /** Cleans up an unlinked blended final program after a failed batch link. */
  discardUnlinkedBlended(): void {
    this.velocity.discardUnlinkedBlended()
  }

  /**
   * Sets a pair of velocity images and textures for GPU time interpolation.
   * Both textures remain owned by the caller.
   */
  setVelocityImages(
    fromImage: PlanarVelocityEncoding,
    fromTexture: WebGLTexture,
    toImage: PlanarVelocityEncoding,
    toTexture: WebGLTexture,
    blend: number
  ): void {
    this.velocity.setPair(fromImage, fromTexture, toImage, toTexture, blend)
  }

  setVelocityBlend(blend: number): void {
    this.velocity.setBlend(blend)
  }

  setColorMap(colormap: Colormap) {
    this.colormap = colormap
    this.program.gl.deleteTexture(this.colormapTexture)
    this.colormapTexture = this.colormap.toTexture(
      this.program.gl,
      FinalRenderer.NUM_SEGMENTS_COLORMAP
    )
  }

  private bindUniforms(program: ShaderProgram, scaling: BoundingBoxScaling): void {
    const velocityImage = this.velocity.image
    if (!velocityImage) {
      throw new Error(
        'Velocity image is not defined, no velocity image was set?'
      )
    }
    const gl = program.gl

    gl.uniform1i(
      program.getUniformLocation('u_boundary_overlay'),
      this.boundaryOverlay ? 1 : 0
    )
    // Scaling parameters for the bounding box.
    gl.uniform2f(
      program.getUniformLocation('u_bbox_scale'),
      scaling.scaleX,
      scaling.scaleY
    )
    gl.uniform2f(
      program.getUniformLocation('u_bbox_offset'),
      scaling.offsetX,
      scaling.offsetY
    )

    // Uniform to set the render style, its values correspond to the values
    // of the StreamlineStyle enum.
    gl.uniform1i(program.getUniformLocation('u_style'), this.style)

    // Uniform to control the opacity of the particle overlay.
    gl.uniform1f(
      program.getUniformLocation('u_particle_opacity'),
      this.particleOverlayOpacity
    )

    gl.uniform3f(
      program.getUniformLocation('u_particle_color'),
      ...this.particleColor
    )

    // Uniforms for the start and end of the colormap.
    gl.uniform1f(
      program.getUniformLocation('u_colormap_start'),
      this.colormap.start
    )
    gl.uniform1f(
      program.getUniformLocation('u_colormap_end'),
      this.colormap.end
    )

    // Uniforms for correctly scaling the velocity.
    gl.uniform2f(
      program.getUniformLocation('u_scale'),
      velocityImage.uScale,
      velocityImage.vScale
    )
    gl.uniform2f(
      program.getUniformLocation('u_offset'),
      velocityImage.uOffset,
      velocityImage.vOffset
    )
  }

  private bindTextures(program: ShaderProgram, particleTexture: WebGLTexture): void {
    if (this.colormapTexture === null || this.velocity.texture === null) {
      throw new Error('Textures have not been initialised.')
    }
    bindTexture(program, 'u_particle_texture', 0, particleTexture)
    bindTexture(program, 'u_colormap_texture', 1, this.colormapTexture)
    bindTexture(program, 'u_velocity_texture', 2, this.velocity.texture)
    this.velocity.bindSecondary(program, 3)
  }
}
