import { expect, test, vi } from 'vite-plus/test'
import { createWebGl2Context } from './utils'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import { GeographicPrograms } from '@/geographic/programs'

import exampleVertexShaderSource from './assets/example.vert.glsl?raw'
import exampleFragmentShaderSource from './assets/example.frag.glsl?raw'

const VALID_SHADER_SOURCE = 'void main() {}'
const INVALID_SHADER_SOURCE = 'void main) {}'
const COMPLETION_STATUS_KHR = 0x91b1

function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource = VALID_SHADER_SOURCE,
  fragmentSource = VALID_SHADER_SOURCE,
) {
  const vertexShader = new VertexShader(gl, vertexSource)
  const fragmentShader = new FragmentShader(gl, fragmentSource)
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  return { program, vertexShader, fragmentShader }
}

function mockParallelShaderCompile(
  gl: WebGL2RenderingContext,
  getCompletionStatus: () => boolean | null,
) {
  const originalGetProgramParameter = gl.getProgramParameter.bind(gl)

  type ExtensionContext = {
    getExtension: (name: string) => unknown
  }

  const extensionContext = gl as ExtensionContext

  vi.spyOn(extensionContext, 'getExtension').mockImplementation(name => {
    if (name === 'KHR_parallel_shader_compile') {
      return { COMPLETION_STATUS_KHR }
    }
    return null
  })

  vi.spyOn(gl, 'getProgramParameter').mockImplementation((program, pname) => {
    if (pname === COMPLETION_STATUS_KHR) {
      return getCompletionStatus()
    }
    return originalGetProgramParameter(program, pname)
  })
}

test('creates and links a new shader program', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl)

  expect(program).toBeDefined()

  await program.link()
  program.destruct()
})

test.each([
  {
    name: 'vertex',
    vertexSource: INVALID_SHADER_SOURCE,
    fragmentSource: VALID_SHADER_SOURCE,
  },
  {
    name: 'fragment',
    vertexSource: VALID_SHADER_SOURCE,
    fragmentSource: INVALID_SHADER_SOURCE,
  },
])('rejects when the $name shader is invalid', async ({
  vertexSource,
  fragmentSource,
}) => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl, vertexSource, fragmentSource)

  await expect(program.link()).rejects.toThrow()

  program.destruct()
})

test('gets attribute locations', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(
    gl,
    exampleVertexShaderSource,
    exampleFragmentShaderSource,
  )

  await program.link()

  const position = program.getAttributeLocation('a_position')
  const textureCoord = program.getAttributeLocation('a_tex_coord')

  expect(position).toBeDefined()
  expect(textureCoord).toBeDefined()

  expect(() => program.getAttributeLocation('non_existent')).toThrow()

  program.destruct()
})

test('gets uniform locations', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(
    gl,
    exampleVertexShaderSource,
    exampleFragmentShaderSource,
  )

  await program.link()

  const factor = program.getUniformLocation('u_factor')
  const texture = program.getUniformLocation('u_texture')
  const fadeAmount = program.getUniformLocation('u_fade_amount')

  expect(factor).toBeDefined()
  expect(texture).toBeDefined()
  expect(fadeAmount).toBeDefined()

  expect(() => program.getUniformLocation('non_existent')).toThrow()

  program.destruct()
})

test('uses a shader program', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl)

  // Using an unlinked program should throw.
  expect(() => program.use()).toThrow()

  await program.link()

  // Using a linked program should succeed.
  expect(() => program.use()).not.toThrow()

  program.destruct()
})

test('detaches and deletes shaders after successful linking', async () => {
  const gl = createWebGl2Context()
  const deleteShaderSpy = vi.spyOn(gl, 'deleteShader')
  const { program, vertexShader, fragmentShader } = createProgram(gl)

  await program.link()

  expect(gl.getAttachedShaders(program.program)).toEqual([])
  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)
  expect(deleteShaderSpy).toHaveBeenCalledWith(vertexShader.shader)
  expect(deleteShaderSpy).toHaveBeenCalledWith(fragmentShader.shader)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  program.destruct()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('deletes shaders after failed linking', async () => {
  const gl = createWebGl2Context()
  const { program, vertexShader, fragmentShader } = createProgram(
    gl,
    INVALID_SHADER_SOURCE,
  )

  await expect(program.link()).rejects.toThrow()

  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)

  program.destruct()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('deletes shaders when destroyed before linking', () => {
  const gl = createWebGl2Context()
  const { program, vertexShader, fragmentShader } = createProgram(gl)

  program.destruct()

  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)
  expect(gl.isProgram(program.program)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('shared shader stays alive until all attached programs have linked', async () => {
  const gl = createWebGl2Context()

  const sharedVertex = new VertexShader(gl, VALID_SHADER_SOURCE)
  const fragmentA = new FragmentShader(gl, VALID_SHADER_SOURCE)
  const fragmentB = new FragmentShader(gl, VALID_SHADER_SOURCE)

  const programA = new ShaderProgram(gl, sharedVertex, fragmentA)
  const programB = new ShaderProgram(gl, sharedVertex, fragmentB)

  await programA.link()

  // The first fragment shader is deleted, but the shared vertex shader
  // must remain alive because it is still used by program B.
  expect(gl.isShader(fragmentA.shader)).toBe(false)
  expect(gl.isShader(sharedVertex.shader)).toBe(true)
  expect(gl.getAttachedShaders(programA.program)).toEqual([])
  expect(gl.getError()).toBe(gl.NO_ERROR)

  await programB.link()

  expect(gl.isShader(sharedVertex.shader)).toBe(false)
  expect(gl.isShader(fragmentB.shader)).toBe(false)
  expect(gl.getAttachedShaders(programB.program)).toEqual([])

  programA.use()
  programB.use()

  expect(gl.getError()).toBe(gl.NO_ERROR)

  programA.destruct()
  programB.destruct()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('GeographicPrograms deletes all created shaders including the shared final vertex shader', async () => {
  const gl = createWebGl2Context()
  const createdShaders: WebGLShader[] = []
  const originalCreateShader = gl.createShader.bind(gl)

  vi.spyOn(gl, 'createShader').mockImplementation(type => {
    const shader = originalCreateShader(type)
    if (shader) createdShaders.push(shader)
    return shader
  })

  const programs = await GeographicPrograms.create(gl, {
    variantName: 'mercator',
    vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
    define: '#define PROJECTION_MERCATOR',
  })

  expect(createdShaders.length).toBeGreaterThan(0)

  for (const shader of createdShaders) {
    expect(gl.isShader(shader)).toBe(false)
  }

  expect(gl.getError()).toBe(gl.NO_ERROR)

  programs.destruct()

  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('waitForLinking rejects cleanly when WebGL context is lost during polling', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl)

  let polls = 0
  let contextLost = false

  vi.spyOn(gl, 'isContextLost').mockImplementation(() => contextLost)

  mockParallelShaderCompile(gl, () => {
    polls++

    if (polls >= 2) {
      contextLost = true
      return null
    }

    return false
  })

  await expect(program.link()).rejects.toThrow(/context was lost/i)

  expect(polls).toBe(2)

  program.destruct()
})

test('waitForLinking rejects cleanly if program is destroyed while polling', async () => {
  const gl = createWebGl2Context()
  const { program, vertexShader, fragmentShader } = createProgram(gl)

  mockParallelShaderCompile(gl, () => false)

  const linkPromise = program.link()
  program.destruct()

  await expect(linkPromise).rejects.toThrow(/destroyed/i)

  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)
})

test('link rejects cleanly if program is destroyed before microtask resumes without KHR_parallel_shader_compile', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl)

  // Simulate KHR_parallel_shader_compile being unavailable.
  vi.spyOn(gl, 'getExtension').mockReturnValue(null)

  const linkPromise = program.link()
  program.destruct()

  await expect(linkPromise).rejects.toThrow(/destroyed/i)

  expect(gl.getError()).toBe(gl.NO_ERROR)
  expect(() => program.use()).toThrow()
})

test('concurrent link() calls share the in-flight link promise', async () => {
  const gl = createWebGl2Context()
  const { program } = createProgram(gl)

  let polls = 0
  mockParallelShaderCompile(gl, () => ++polls >= 2)

  const linkSpy = vi.spyOn(gl, 'linkProgram')

  await Promise.all([program.link(), program.link()])

  expect(linkSpy).toHaveBeenCalledTimes(1)
  expect(gl.getError()).toBe(gl.NO_ERROR)

  program.destruct()
})