import { bindDensity } from './density'
import { bindPlanarBlendUniforms, linkBlendedSync } from './planar-blend'
import { SpeedCurve } from '../utils/speedcurve'
import {
  ShaderProgram,
  bindAttribute,
  createAndFillStaticBuffer,
  bindTexture
} from '../utils/shader-program'
import type { PlanarVelocityEncoding } from '../utils/velocity-image'

export class ParticleBuffers {
  private readonly gl: WebGL2RenderingContext
  readonly data: WebGLBuffer
  readonly age: WebGLBuffer
  /** Start and end of the last step, equal if the particle was respawned. */
  readonly segment: WebGLBuffer
  private readonly corners: WebGLBuffer
  readonly renderVertexArray: WebGLVertexArrayObject
  readonly vertexArray: WebGLVertexArrayObject

  constructor(gl: WebGL2RenderingContext, numParticlesAllocate: number, dataLocation: number, ageLocation: number) {
    this.gl = gl
    this.data = ParticleBuffers.createBuffer(gl, 4, numParticlesAllocate)
    this.age = ParticleBuffers.createBuffer(gl, 1, numParticlesAllocate)
    this.segment = ParticleBuffers.createBuffer(gl, 4, numParticlesAllocate)
    this.vertexArray = gl.createVertexArray()
    gl.bindVertexArray(this.vertexArray)
    bindAttribute(gl, this.data, dataLocation, 4)
    bindAttribute(gl, this.age, ageLocation, 1)

    // Both render shaders share these locations. Only the quad corners
    // advance per vertex; each instance reads one transform-feedback record.
    this.renderVertexArray = gl.createVertexArray()
    gl.bindVertexArray(this.renderVertexArray)
    this.corners = createAndFillStaticBuffer(
      gl,
      new Float32Array([0.5, 0.5, -0.5, 0.5, 0.5, -0.5, -0.5, -0.5])
    )
    bindAttribute(gl, this.corners, 0, 2)
    bindAttribute(gl, this.data, 1, 4)
    gl.vertexAttribDivisor(1, 1)
    bindAttribute(gl, this.age, 2, 1)
    gl.vertexAttribDivisor(2, 1)
    bindAttribute(gl, this.segment, 3, 4)
    gl.vertexAttribDivisor(3, 1)
    gl.bindVertexArray(null)
  }

  destroy(): void {
    this.gl.deleteVertexArray(this.vertexArray)
    this.gl.deleteVertexArray(this.renderVertexArray)
    this.gl.deleteBuffer(this.corners)
    this.gl.deleteBuffer(this.data)
    this.gl.deleteBuffer(this.age)
    this.gl.deleteBuffer(this.segment)
  }

  initialise(
    initialCoordinates: Float32Array,
    initialAges: Float32Array
  ): void {
    const gl = this.gl

    gl.bindBuffer(gl.ARRAY_BUFFER, this.data)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, initialCoordinates)

    gl.bindBuffer(gl.ARRAY_BUFFER, this.age)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, initialAges)

    // Particles have not moved yet: their segments are dots.
    const segments = initialCoordinates.map(
      (_, i) => initialCoordinates[i - (i % 4) + (i % 2)]!
    )
    gl.bindBuffer(gl.ARRAY_BUFFER, this.segment)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, segments)

    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  resetAges(newAges: Float32Array): void {
    const gl = this.gl
    gl.bindBuffer(gl.ARRAY_BUFFER, this.age)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, newAges)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
  }

  private static createBuffer(
    gl: WebGL2RenderingContext,
    numFloatsPerParticle: number,
    numParticlesAllocate: number
  ): WebGLBuffer {
    const buffer = gl.createBuffer()
    const numBytesBuffer = 4 * numFloatsPerParticle * numParticlesAllocate
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, numBytesBuffer, gl.DYNAMIC_COPY)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    return buffer
  }
}

export class ParticlePropagator {
  private readonly program: ShaderProgram
  private readonly createBlendedProgram?: () => ShaderProgram
  private blendedProgram: ShaderProgram | null = null
  private width: number
  private height: number
  private numParticles: number
  private maxAge: number
  private speedCurve: SpeedCurve
  private inputBuffers: ParticleBuffers | null
  private outputBuffers: ParticleBuffers | null
  private transformFeedback: WebGLTransformFeedback | null
  private velocityImage: PlanarVelocityEncoding | null
  private velocityTexture: WebGLTexture | null
  private velocityImageTo: PlanarVelocityEncoding | null = null
  private velocityTextureTo: WebGLTexture | null = null
  private velocityBlend = 0

  constructor(
    program: ShaderProgram,
    width: number,
    height: number,
    numParticles: number,
    maxAge: number,
    speedCurve: SpeedCurve,
    createBlendedProgram?: () => ShaderProgram
  ) {
    this.program = program
    this.createBlendedProgram = createBlendedProgram
    this.width = width
    this.height = height

    this.numParticles = numParticles
    this.maxAge = maxAge

    this.velocityImage = null
    this.velocityTexture = null
    this.speedCurve = speedCurve

    this.inputBuffers = null
    this.outputBuffers = null
    this.transformFeedback = null
  }

  get buffers(): ParticleBuffers {
    if (!this.outputBuffers) {
      throw new Error(
        'No output buffer defined, particle renderer was not initialised?'
      )
    }
    return this.outputBuffers
  }

  initialise(): void {
    const gl = this.program.gl

    this.resetBuffers()
    this.transformFeedback = gl.createTransformFeedback()
  }

  destruct(): void {
    const gl = this.program.gl
    if (this.inputBuffers) this.inputBuffers.destroy()
    if (this.outputBuffers) this.outputBuffers.destroy()

    gl.deleteTransformFeedback(this.transformFeedback)
    this.blendedProgram?.destruct()
    this.blendedProgram = null
    this.program.destruct()
  }

  setDimensions(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  /**
   * Sets the velocity image and its texture; the texture is owned by the
   * caller, which is responsible for deleting it.
   */
  setVelocityImage(
    velocityImage: PlanarVelocityEncoding,
    velocityTexture: WebGLTexture
  ): void {
    this.velocityImage = velocityImage
    this.velocityTexture = velocityTexture
    this.velocityImageTo = null
    this.velocityTextureTo = null
    this.velocityBlend = 0
  }

  /** Compiles and links the blended propagation shader if not already ready. */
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

  setNumParticles(numParticles: number): void {
    this.numParticles = numParticles

    this.resetBuffers()
  }

  setMaxAge(maxAge: number): void {
    this.maxAge = maxAge

    // Reset all particle ages to spread all over the new age range.
    this.resetBuffers()
  }

  setSpeedCurve(speedCurve: SpeedCurve): void {
    this.speedCurve = speedCurve
  }

  resetBuffers(): void {
    if (this.inputBuffers) this.inputBuffers.destroy()
    if (this.outputBuffers) this.outputBuffers.destroy()

    const gl = this.program.gl
    const data = this.program.getAttributeLocation('a_particle_data')
    const age = this.program.getAttributeLocation('a_particle_age')
    this.inputBuffers = new ParticleBuffers(gl, this.numParticles, data, age)
    this.outputBuffers = new ParticleBuffers(gl, this.numParticles, data, age)

    // Initialise input buffer with random particle positions and ages.
    const initialCoordinates = this.generateInitialParticleData()
    const initialAges = this.generateInitialParticleAges()
    this.inputBuffers.initialise(initialCoordinates, initialAges)

    // Since we swap the buffers immediately in the update function, swap them
    // here too.
    this.swapBuffers()
  }

  resetAges(): void {
    const initialAges = this.generateInitialParticleAges()
    // Set the new ages on the output buffer, since we swap the buffers at the
    // start of rendering.
    this.outputBuffers?.resetAges(initialAges)
  }

  update(
    dt: number,
    density?: WebGLTexture,
    inflowSeeding = false,
    perimeterTreeTexture?: WebGLTexture | null,
    firstStep = true
  ): void {
    const isBlended = this.velocityTextureTo !== null
    const program = isBlended ? this.blendedProgram! : this.program
    const gl = program.gl
    program.use()

    if (!this.inputBuffers || !this.outputBuffers) {
      throw new Error(
        'Input buffer and/or output buffer is not defined, particle renderer was not initialised?'
      )
    }
    if (!this.velocityTexture) {
      throw new Error(
        'Velocity texture is not defined, no velocity image was set?'
      )
    }

    // We need to swap the buffers before we do the update, since we use the
    // output buffer in later rendering steps, so it should not have been
    // swapped out.
    this.swapBuffers()

    gl.bindVertexArray(this.inputBuffers.vertexArray)
    if (firstStep) {
      // Readback may have left a future feedback target bound as ARRAY_BUFFER.
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      bindTexture(program, 'u_velocity_texture', 0, this.velocityTexture)
      if (perimeterTreeTexture) {
        bindTexture(program, 'u_perimeter_tree', 1, perimeterTreeTexture)
      } else {
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, null)
        gl.uniform1i(program.getUniformLocation('u_perimeter_tree'), 1)
      }
      if (isBlended && this.velocityImageTo && this.velocityTextureTo) {
        bindPlanarBlendUniforms(
          program,
          2,
          this.velocityTextureTo,
          this.velocityImageTo,
          this.velocityBlend
        )
      }
      gl.uniform1i(
        program.getUniformLocation('u_inflow_seeding'),
        inflowSeeding ? 1 : 0
      )
      bindDensity(program, density)
      this.bindUniforms(program, dt)
    }

    // Bind transform feedback and buffer so we can write the updated positions
    // of the particles from the vertex shader to the output buffer.
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.transformFeedback)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.outputBuffers.data)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, this.outputBuffers.age)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 2, this.outputBuffers.segment)

    // Do not run the fragment shader; we do the particle updates in the vertex
    // shader only.
    gl.enable(gl.RASTERIZER_DISCARD)

    gl.beginTransformFeedback(gl.POINTS)
    gl.drawArrays(gl.POINTS, 0, this.numParticles)
    gl.endTransformFeedback()

    // Re-enable the fragment shader and unbind the transform feedback.
    gl.disable(gl.RASTERIZER_DISCARD)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, null)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 2, null)
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null)
    gl.bindVertexArray(null)
  }

  private bindUniforms(program: ShaderProgram, dt: number): void {
    if (!this.velocityImage) {
      throw new Error(
        'Velocity image is not defined, no velocity image was set?'
      )
    }
    const gl = program.gl

    // Time step such that the propagation is proportional to the time spent on
    // this frame.
    gl.uniform1f(program.getUniformLocation('u_dt'), dt)

    // Uniforms for correctly scaling the velocity.
    gl.uniform1f(
      program.getUniformLocation('u_aspect_ratio'),
      this.height / this.width
    )
    gl.uniform2f(
      program.getUniformLocation('u_scale_in'),
      this.velocityImage.uScale,
      this.velocityImage.vScale
    )
    gl.uniform2f(
      program.getUniformLocation('u_offset_in'),
      this.velocityImage.uOffset,
      this.velocityImage.vOffset
    )
    gl.uniform1f(
      program.getUniformLocation('u_speed_factor'),
      this.speedCurve.exponent === 0
        ? this.speedCurve.baseFactor
        : this.speedCurve.factor
    )
    gl.uniform1f(
      program.getUniformLocation('u_speed_exponent'),
      this.speedCurve.exponent
    )

    // Select a range of particle indices to eliminate and replace by newly
    // generated positions.
    gl.uniform1f(program.getUniformLocation('u_max_age'), this.maxAge)
  }

  private swapBuffers(): void {
    const temp = this.inputBuffers
    this.inputBuffers = this.outputBuffers
    this.outputBuffers = temp
  }

  private generateInitialParticleData(): Float32Array {
    const data = new Float32Array(this.numParticles * 4)
    for (let i = 0; i < this.numParticles; i++) {
      const [x, y] = ParticlePropagator.randomClipCoords()
      const index = 4 * i
      data[index] = x
      data[index + 1] = y
      // Initialise velocity at almost, but not quite zero. If we initialise at
      // exactly 0, the shader logic will interpret this as "undefined speed".
      data[index + 2] = 1e-6
      data[index + 3] = 1e-6
    }
    return data
  }

  private generateInitialParticleAges(): Float32Array {
    const ages = new Float32Array(this.numParticles)
    for (let i = 0; i < this.numParticles; i++) {
      // Generate random ages such that not all particles die at the same time.
      ages[i] = Math.random() * this.maxAge // NOSONAR(S2245) - Non-cryptographic random used for visual effect
    }
    return ages
  }

  private static randomClipCoords(): [number, number] {
    const randomClipCoord = () => Math.random() * 2 - 1 // NOSONAR(S2245) - Non-cryptographic random used for visual effect
    return [randomClipCoord(), randomClipCoord()]
  }
}
