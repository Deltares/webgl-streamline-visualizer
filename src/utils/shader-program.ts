import type { FragmentShader, VertexShader } from './shader'

/**
 * A WebGL2 shader program.
 *
 * This also contains the locations of all its active attributes and uniforms.
 */
export class ShaderProgram {
  readonly gl: WebGL2RenderingContext
  readonly program: WebGLProgram

  private readonly vertexShader: VertexShader
  private readonly fragmentShader: FragmentShader
  private isLinked: boolean
  private shadersAttached: boolean
  private isDestroyed: boolean
  private pendingLink: Promise<void> | null
  private cancelPendingLink: (() => void) | null
  private readonly attributes: Map<string, number>
  private readonly uniforms: Map<string, WebGLUniformLocation>

  constructor(
    gl: WebGL2RenderingContext,
    vertexShader: VertexShader,
    fragmentShader: FragmentShader,
    transformFeedbackVaryings?: string[],
    attributeLocations?: Record<string, number>
  ) {
    // Create WebGL shader program and attach shaders.
    const program = gl.createProgram()
    if (program === null) {
      throw new Error('Failed to create shader program.')
    }
    let vertexAttached = false
    let fragmentAttached = false
    try {
      vertexShader.attach(program)
      vertexAttached = true
      fragmentShader.attach(program)
      fragmentAttached = true

      // Optionally bind transform feedback varyings.
      if (transformFeedbackVaryings) {
        gl.transformFeedbackVaryings(
          program,
          transformFeedbackVaryings,
          gl.SEPARATE_ATTRIBS
        )
      }

      // Optionally fix attribute locations, so that vertex arrays can be shared
      // between programs, e.g. between the projection variants of a program.
      if (attributeLocations) {
        for (const [name, location] of Object.entries(attributeLocations)) {
          gl.bindAttribLocation(program, location, name)
        }
      }
    } catch (error) {
      if (fragmentAttached) fragmentShader.detach(program)
      if (vertexAttached) vertexShader.detach(program)
      gl.deleteProgram(program)
      throw error
    }

    this.gl = gl
    this.vertexShader = vertexShader
    this.fragmentShader = fragmentShader
    this.program = program
    this.isLinked = false
    this.shadersAttached = true
    this.isDestroyed = false
    this.pendingLink = null
    this.cancelPendingLink = null
    this.attributes = new Map()
    this.uniforms = new Map()
  }

  get linked(): boolean {
    return this.isLinked
  }

  destruct(): void {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.isLinked = false
    this.cancelPendingLink?.()
    this.cancelPendingLink = null
    this.detachShaders()
    this.gl.deleteProgram(this.program)
  }

  async link(): Promise<void> {
    // Do not try to link more than once.
    if (this.isLinked) return
    if (this.isDestroyed) {
      throw new Error('Cannot link a destroyed shader program.')
    }
    if (this.pendingLink) return this.pendingLink
    if (!this.shadersAttached) {
      throw new Error(
        'Shader program cannot be re-linked after a failed link attempt.'
      )
    }

    const linkPromise = (async () => {
      this.beginLink()
      try {
        await this.waitForLinking()
        if (this.isDestroyed) {
          throw new Error('Shader program was destroyed while linking.')
        }
        this.finishLink()
      } finally {
        this.detachShaders()
      }
    })()

    this.pendingLink = linkPromise
    try {
      await linkPromise
    } finally {
      if (this.pendingLink === linkPromise) {
        this.pendingLink = null
      }
    }
  }

  /**
   * Synchronously compiles and links the shader program.
   *
   * Used for lazily instantiated small variants (such as planar time-blended
   * shaders) that must be ready immediately before the next synchronous draw.
   */
  linkSync(): void {
    ShaderProgram.linkAllSync([this])
  }

  /**
   * Synchronously compiles and links multiple shader programs as a batch,
   * issuing `gl.linkProgram` for every unlinked program before querying any
   * `LINK_STATUS` so ANGLE can compile them in parallel across worker threads.
   */
  static linkAllSync(programs: readonly ShaderProgram[]): void {
    const pending: ShaderProgram[] = []
    for (const program of programs) {
      if (program.isLinked) continue
      if (program.isDestroyed) {
        throw new Error('Cannot link a destroyed shader program.')
      }
      if (!program.shadersAttached) {
        throw new Error(
          'Shader program cannot be re-linked after a failed link attempt.'
        )
      }
      pending.push(program)
    }
    if (pending.length === 0) return
    const started: ShaderProgram[] = []
    try {
      for (const program of pending) {
        program.beginLink()
        started.push(program)
      }
      for (const program of started) {
        program.finishLink()
      }
    } finally {
      for (const program of started) {
        program.detachShaders()
      }
    }
  }

  private beginLink(): void {
    this.vertexShader.compile()
    this.fragmentShader.compile()
    this.gl.linkProgram(this.program)
  }

  private finishLink(): void {
    if (this.gl.isContextLost()) {
      throw new Error('WebGL context was lost while linking shader program.')
    }
    this.checkLinkStatus()
    this.updateActiveAttributes()
    this.updateActiveUniforms()
    this.isLinked = true
  }

  use(): void {
    if (!this.isLinked) {
      throw new Error('Link shader program before using it.')
    }
    this.gl.useProgram(this.program)
  }

  getAttributeLocation(name: string): number {
    if (!this.isLinked) {
      throw new Error('Link shader program before getting attribute locations.')
    }
    const location = this.attributes.get(name)
    if (location === undefined)
      throw new Error(`No attribute "${name}" exists.`)
    return location
  }

  getUniformLocation(name: string): WebGLUniformLocation {
    if (!this.isLinked) {
      throw new Error('Link shader program before getting uniform locations.')
    }
    const location = this.uniforms.get(name)
    if (location === undefined) throw new Error(`No uniform "${name}" exists.`)
    return location
  }

  /**
   * Returns the location of a uniform, or null if the program has no active
   * uniform of that name, e.g. because the compiler removed an unused one.
   */
  findUniformLocation(name: string): WebGLUniformLocation | null {
    if (!this.isLinked) {
      throw new Error('Link shader program before getting uniform locations.')
    }
    return this.uniforms.get(name) ?? null
  }

  private detachShaders(): void {
    if (!this.shadersAttached) return
    this.shadersAttached = false
    this.vertexShader.detach(this.program)
    this.fragmentShader.detach(this.program)
  }

  private async waitForLinking(): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Shader program was destroyed while linking.')
    }
    if (this.gl.isContextLost()) {
      throw new Error('WebGL context was lost while linking shader program.')
    }

    // If available, use the KHR_parallel_shader_compile extension to have a
    // non-blocking call for checking the link status.
    const ext = this.gl.getExtension('KHR_parallel_shader_compile')

    // If not available, just wait for linking synchronously by checking the
    // link status.
    if (!ext) {
      // Getting the link status will block until linking has been completed.
      this.gl.getProgramParameter(this.program, this.gl.LINK_STATUS)
      if (this.gl.isContextLost()) {
        throw new Error('WebGL context was lost while linking shader program.')
      }
      return
    }

    // Poll linking status periodically, allowing the main thread to continue in
    // the mean time.
    const pollInterval = 4
    return new Promise((resolve, reject) => {
      let timerId: ReturnType<typeof setTimeout> | null = null

      const cleanup = () => {
        if (timerId !== null) {
          clearTimeout(timerId)
          timerId = null
        }
        if (this.cancelPendingLink === cancel) {
          this.cancelPendingLink = null
        }
      }

      const cancel = () => {
        cleanup()
        reject(new Error('Shader program was destroyed while linking.'))
      }

      this.cancelPendingLink = cancel

      const checkStatus = () => {
        timerId = null
        if (this.isDestroyed) {
          cleanup()
          reject(new Error('Shader program was destroyed while linking.'))
          return
        }
        if (this.gl.isContextLost()) {
          cleanup()
          reject(
            new Error('WebGL context was lost while linking shader program.')
          )
          return
        }
        const isLinked = this.gl.getProgramParameter(
          this.program,
          ext.COMPLETION_STATUS_KHR
        ) as boolean | null
        if (this.gl.isContextLost()) {
          cleanup()
          reject(
            new Error('WebGL context was lost while linking shader program.')
          )
          return
        }
        if (isLinked || isLinked === null) {
          cleanup()
          resolve()
        } else {
          timerId = setTimeout(checkStatus, pollInterval)
        }
      }

      checkStatus()
    })
  }

  private checkLinkStatus(): void {
    const gl = this.gl
    // Always check link status, even when not in debug mode.
    const isSuccess = this.gl.getProgramParameter(
      this.program,
      gl.LINK_STATUS
    ) as boolean
    if (!isSuccess) {
      if (gl.isContextLost()) {
        throw new Error('WebGL context was lost while linking shader program.')
      }
      // Check whether the shaders have been successfully compiled. We do not
      // check for errors when compiling shaders, because we want to avoid
      // blocking the main thread.
      const checkShaderStatus = (
        shader: VertexShader | FragmentShader,
        name: string
      ) => {
        const inner = shader.shader
        const isSuccess = gl.getShaderParameter(
          inner,
          gl.COMPILE_STATUS
        ) as boolean
        if (!isSuccess) {
          const message = gl.getShaderInfoLog(inner)
          throw new Error(`Failed to compile ${name} shader: ${message}`)
        }
      }
      checkShaderStatus(this.vertexShader, 'vertex')
      checkShaderStatus(this.fragmentShader, 'fragment')

      const linkMessage = gl.getProgramInfoLog(this.program)
      throw new Error(`Failed to link program: ${linkMessage}`)
    }
  }

  private updateActiveAttributes(): void {
    const gl = this.gl
    const program = this.program

    // Add all active attributes for this program to a map.
    const numAttributes = gl.getProgramParameter(
      program,
      gl.ACTIVE_ATTRIBUTES
    ) as number
    for (let i = 0; i < numAttributes; i++) {
      const attribute = gl.getActiveAttrib(program, i)
      if (attribute === null) continue

      const location = gl.getAttribLocation(program, attribute.name)
      this.attributes.set(attribute.name, location)
    }
  }

  private updateActiveUniforms(): void {
    const gl = this.gl
    const program = this.program

    // Add all active uniforms for this program to a map.
    const numUniforms = gl.getProgramParameter(
      program,
      gl.ACTIVE_UNIFORMS
    ) as number
    for (let i = 0; i < numUniforms; i++) {
      const uniform = gl.getActiveUniform(program, i)
      if (uniform === null) continue

      const uniformLocation = gl.getUniformLocation(program, uniform.name)
      if (uniformLocation === null) continue
      this.uniforms.set(uniform.name, uniformLocation)
    }
  }
}

/**
 * Creates and fills a WebGL2 buffer.
 *
 * @param gl WebGL2 rendering context.
 * @param data values to fill the buffer with.
 * @returns filled WebGL2 buffer.
 */
export function createAndFillStaticBuffer(
  gl: WebGL2RenderingContext,
  data: AllowSharedBufferSource
): WebGLBuffer {
  const buffer = gl.createBuffer()
  if (buffer === null) {
    throw new Error('Failed to create buffer.')
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW)
  gl.bindBuffer(gl.ARRAY_BUFFER, null)

  return buffer
}

/**
 * Binds an N-dimensional (floating-point) buffer to an attribute.
 *
 * @param gl WebGL2 rendering context.
 * @param buffer buffer to bind to the attribute.
 * @param attribute index of the attribute to bind.
 * @param numComponents number of components of the attribute (e.g. 2 for a vec2)
 */
export function bindAttribute(
  gl: WebGL2RenderingContext,
  buffer: WebGLBuffer,
  attribute: number,
  numComponents: number
) {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.enableVertexAttribArray(attribute)
  const type = gl.FLOAT
  const doNormalise = false
  // Use the default stride, i.e. assume that data of each component follow each other directly,
  // without any padding.
  const stride = 0
  const offset = 0
  gl.vertexAttribPointer(
    attribute,
    numComponents,
    type,
    doNormalise,
    stride,
    offset
  )
  gl.bindBuffer(gl.ARRAY_BUFFER, null)
}

/**
 * Binds a texture to a texture unit and uniform.
 *
 * @param program Shader program.
 * @param uniform Name of the uniform to bind to.
 * @param unit Texture unit to use.
 * @param texture Texture to bind.
 */
export function bindTexture(
  program: ShaderProgram,
  uniform: string,
  unit: number,
  texture: WebGLTexture
): void {
  const gl = program.gl
  gl.activeTexture(gl.TEXTURE0 + unit)
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.uniform1i(program.getUniformLocation(uniform), unit)
}

/**
 * Like {@link bindTexture}, but skips a uniform that the program does not use.
 * Multi-grid variants of shaders do not read `u_velocity_values`, for example.
 */
export function bindUsedTexture(
  program: ShaderProgram,
  uniform: string,
  unit: number,
  texture: WebGLTexture
): void {
  if (program.findUniformLocation(uniform)) {
    bindTexture(program, uniform, unit, texture)
  }
}
