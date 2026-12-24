import { blendCanvas } from './canvas-blend'
import { bindPlanarBlendUniforms, linkBlendedSync } from './planar-blend'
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
  private readonly createBlendedProgram?: () => ShaderProgram
  private blendedProgram: ShaderProgram | null = null
  private positionBuffer: WebGLBuffer | null
  private texCoordBuffer: WebGLBuffer | null
  private vertexArray: WebGLVertexArrayObject | null
  private velocityImage: PlanarVelocityEncoding | null
  private velocityImageTo: PlanarVelocityEncoding | null = null
  private colormap: Colormap
  private colormapTexture: WebGLTexture | null
  private velocityTexture: WebGLTexture | null
  private velocityTextureTo: WebGLTexture | null = null
  private velocityBlend = 0

  constructor(
    program: ShaderProgram,
    style: StreamlineStyle,
    colormap: Colormap,
    particleOverlayOpacity: number = 1.0,
    createBlendedProgram?: () => ShaderProgram
  ) {
    this.program = program
    this.createBlendedProgram = createBlendedProgram
    this.style = style
    this.particleOverlayOpacity = particleOverlayOpacity
    this.positionBuffer = null
    this.texCoordBuffer = null
    this.vertexArray = null
    this.velocityImage = null
    this.colormap = colormap
    this.colormapTexture = null
    this.velocityTexture = null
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
    this.blendedProgram?.destruct()
    this.blendedProgram = null
    this.program.destruct()
  }

  render(particleTexture: WebGLTexture, scaling: BoundingBoxScaling, applyBlend = blendCanvas): void {
    const program = this.velocityTextureTo ? this.blendedProgram! : this.program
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

  /**
   * Sets the velocity image and its texture; the texture is owned by the
   * caller, which is responsible for deleting it.
   */
  setVelocityImage(
    velocityImage: PlanarVelocityEncoding,
    velocityTexture: WebGLTexture
  ) {
    this.velocityImage = velocityImage
    this.velocityTexture = velocityTexture
    this.velocityImageTo = null
    this.velocityTextureTo = null
    this.velocityBlend = 0
  }

  /** Compiles and links the blended final shader if not already ready. */
  prepareBlended(): void {
    this.blendedProgram = linkBlendedSync(
      this.blendedProgram,
      this.createBlendedProgram!
    )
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
    this.prepareBlended()
    this.velocityImage = fromImage
    this.velocityTexture = fromTexture
    this.velocityImageTo = toImage
    this.velocityTextureTo = toTexture
    this.velocityBlend = blend
  }

  setVelocityBlend(blend: number): void {
    this.velocityBlend = blend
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
    if (!this.velocityImage) {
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
      this.velocityImage.uScale,
      this.velocityImage.vScale
    )
    gl.uniform2f(
      program.getUniformLocation('u_offset'),
      this.velocityImage.uOffset,
      this.velocityImage.vOffset
    )
  }

  private bindTextures(program: ShaderProgram, particleTexture: WebGLTexture): void {
    if (this.colormapTexture === null || this.velocityTexture === null) {
      throw new Error('Textures have not been initialised.')
    }
    bindTexture(program, 'u_particle_texture', 0, particleTexture)
    bindTexture(program, 'u_colormap_texture', 1, this.colormapTexture)
    bindTexture(program, 'u_velocity_texture', 2, this.velocityTexture)
    if (this.velocityImageTo && this.velocityTextureTo) {
      bindPlanarBlendUniforms(
        program,
        3,
        this.velocityTextureTo,
        this.velocityImageTo,
        this.velocityBlend
      )
    }
  }
}
