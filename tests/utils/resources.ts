import { expect, vi } from 'vite-plus/test'

export interface ResourceTracker {
  buffers: WebGLBuffer[]
  textures: WebGLTexture[]
  framebuffers: WebGLFramebuffer[]
  vaos: WebGLVertexArrayObject[]
  programs: WebGLProgram[]
  shaders: WebGLShader[]

  expectDeleted(): void
}

function track<T>(create: () => T, resources: NonNullable<T>[]): () => T {
  return () => {
    const resource = create()

    if (resource != null) {
      resources.push(resource)
    }

    return resource
  }
}

export function trackResources(gl: WebGL2RenderingContext): ResourceTracker {
  const buffers: WebGLBuffer[] = []
  const textures: WebGLTexture[] = []
  const framebuffers: WebGLFramebuffer[] = []
  const vaos: WebGLVertexArrayObject[] = []
  const programs: WebGLProgram[] = []
  const shaders: WebGLShader[] = []

  // Capture original methods before installing spies.
  const createBuffer = gl.createBuffer.bind(gl)
  const createTexture = gl.createTexture.bind(gl)
  const createFramebuffer = gl.createFramebuffer.bind(gl)
  const createVertexArray = gl.createVertexArray.bind(gl)
  const createProgram = gl.createProgram.bind(gl)
  const createShader = gl.createShader.bind(gl)

  vi.spyOn(gl, 'createBuffer').mockImplementation(track(createBuffer, buffers))

  vi.spyOn(gl, 'createTexture').mockImplementation(
    track(createTexture, textures)
  )

  vi.spyOn(gl, 'createFramebuffer').mockImplementation(
    track(createFramebuffer, framebuffers)
  )

  vi.spyOn(gl, 'createVertexArray').mockImplementation(
    track(createVertexArray, vaos)
  )

  vi.spyOn(gl, 'createProgram').mockImplementation(
    track(createProgram, programs)
  )

  vi.spyOn(gl, 'createShader').mockImplementation(type => {
    const shader = createShader(type)

    if (shader) {
      shaders.push(shader)
    }

    return shader
  })

  return {
    buffers,
    textures,
    framebuffers,
    vaos,
    programs,
    shaders,

    expectDeleted() {
      for (const buffer of buffers)
        expectResourceDeleted(gl.isBuffer(buffer), 'buffer')
      for (const texture of textures) {
        expectResourceDeleted(gl.isTexture(texture), 'texture')
      }

      for (const framebuffer of framebuffers) {
        expectResourceDeleted(gl.isFramebuffer(framebuffer), 'framebuffer')
      }

      for (const vao of vaos) {
        expectResourceDeleted(gl.isVertexArray(vao), 'vertex array')
      }

      for (const program of programs) {
        expectResourceDeleted(gl.isProgram(program), 'program')
      }

      for (const shader of shaders) {
        expectResourceDeleted(gl.isShader(shader), 'shader')
      }
    }
  }
}

function expectResourceDeleted(exists: boolean, resourceType: string): void {
  if (exists) {
    throw new Error(`WebGL ${resourceType} was not deleted`)
  }
}
/** Hold shader linking open so disposal can be tested mid-initialisation. */
export async function expectPendingDensityCleanup(
  gl: WebGL2RenderingContext,
  visualiser: {
    updateOptions(options: { adaptiveDensity: boolean }): Promise<void>
    destruct(): void
  }
): Promise<void> {
  const COMPLETION_STATUS_KHR = 0x91b1
  const getExtension = gl.getExtension.bind(gl)
  const getProgramParameter = gl.getProgramParameter.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) =>
    name === 'KHR_parallel_shader_compile'
      ? { COMPLETION_STATUS_KHR }
      : getExtension(name)
  )
  vi.spyOn(gl, 'getProgramParameter').mockImplementation((program, name) =>
    name === COMPLETION_STATUS_KHR ? false : getProgramParameter(program, name)
  )
  const resources = trackResources(gl)
  const errorSpy = vi.spyOn(console, 'error')
  try {
    const update = visualiser.updateOptions({ adaptiveDensity: true })
    expect(resources.programs).toHaveLength(5)
    expect(resources.shaders.length).toBeGreaterThan(0)
    expect(resources.vaos).toHaveLength(1)
    visualiser.destruct()
    resources.expectDeleted()
    await expect(update).resolves.toBeUndefined()
    expect(errorSpy).not.toHaveBeenCalled()
    expect(gl.getError()).toBe(gl.NO_ERROR)
  } finally {
    errorSpy.mockRestore()
  }
}
