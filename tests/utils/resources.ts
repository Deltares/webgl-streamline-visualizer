import { vi } from 'vite-plus/test'

export interface ResourceTracker {
  textures: WebGLTexture[]
  framebuffers: WebGLFramebuffer[]
  vaos: WebGLVertexArrayObject[]
  programs: WebGLProgram[]
  shaders: WebGLShader[]

  expectDeleted(): void
}

export function trackResources(
  gl: WebGL2RenderingContext
): ResourceTracker {
  const textures: WebGLTexture[] = []
  const framebuffers: WebGLFramebuffer[] = []
  const vaos: WebGLVertexArrayObject[] = []
  const programs: WebGLProgram[] = []
  const shaders: WebGLShader[] = []

  function track<T>(
    create: () => T,
    resources: NonNullable<T>[]
  ): () => T {
    return () => {
      const resource = create()

      if (resource != null) {
        resources.push(resource)
      }

      return resource
    }
  }

  // Capture original methods before installing spies.
  const createTexture = gl.createTexture.bind(gl)
  const createFramebuffer = gl.createFramebuffer.bind(gl)
  const createVertexArray = gl.createVertexArray.bind(gl)
  const createProgram = gl.createProgram.bind(gl)
  const createShader = gl.createShader.bind(gl)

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

  vi.spyOn(gl, 'createShader').mockImplementation(
    type => {
      const shader = createShader(type)

      if (shader) {
        shaders.push(shader)
      }

      return shader
    }
  )

  return {
    textures,
    framebuffers,
    vaos,
    programs,
    shaders,

    expectDeleted() {
      for (const texture of textures) {
        expectResourceDeleted(
          gl.isTexture(texture),
          'texture'
        )
      }

      for (const framebuffer of framebuffers) {
        expectResourceDeleted(
          gl.isFramebuffer(framebuffer),
          'framebuffer'
        )
      }

      for (const vao of vaos) {
        expectResourceDeleted(
          gl.isVertexArray(vao),
          'vertex array'
        )
      }

      for (const program of programs) {
        expectResourceDeleted(
          gl.isProgram(program),
          'program'
        )
      }

      for (const shader of shaders) {
        expectResourceDeleted(
          gl.isShader(shader),
          'shader'
        )
      }
    }
  }
}

function expectResourceDeleted(
  exists: boolean,
  resourceType: string
): void {
  if (exists) {
    throw new Error(
      `WebGL ${resourceType} was not deleted`
    )
  }
}