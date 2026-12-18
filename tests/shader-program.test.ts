import { expect, test, vi } from 'vite-plus/test'
import { createWebGl2Context } from './utils'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import { GeographicPrograms } from '@/geographic/programs'

import exampleVertexShaderSource from './assets/example.vert.glsl?raw'
import exampleFragmentShaderSource from './assets/example.frag.glsl?raw'

test('creates and links a new shader program', async () => {
  const gl = createWebGl2Context()

  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)
  expect(program).toBeDefined()

  await program.link()
})

test('creates and links a new shader program with vertex shader error', async () => {
  const gl = createWebGl2Context()

  // Syntax error in vertex shader.
  const vertexShader = new VertexShader(gl, 'void main) {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  await expect(async () => await program.link()).rejects.toThrow()
})

test('creates and links a new shader program with fragment shader error', async () => {
  const gl = createWebGl2Context()

  const vertexShader = new VertexShader(gl, 'void main) {}')
  // Syntax error in fragment shader.
  const fragmentShader = new FragmentShader(gl, 'void main) {}')

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  await expect(async () => await program.link()).rejects.toThrow()
})

test('gets attribute locations', async () => {
  const gl = createWebGl2Context()

  const vertexShader = new VertexShader(gl, exampleVertexShaderSource)
  const fragmentShader = new FragmentShader(gl, exampleFragmentShaderSource)

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)
  await program.link()

  const position = program.getAttributeLocation('a_position')
  const textureCoord = program.getAttributeLocation('a_tex_coord')

  expect(position).toBeDefined()
  expect(textureCoord).toBeDefined()

  expect(() => program.getAttributeLocation('non_existent')).toThrow()
})

test('gets uniform locations', async () => {
  const gl = createWebGl2Context()

  const vertexShader = new VertexShader(gl, exampleVertexShaderSource)
  const fragmentShader = new FragmentShader(gl, exampleFragmentShaderSource)

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)
  await program.link()

  // Vertex shader uniform.
  const factor = program.getUniformLocation('u_factor')
  // Fragment shader uniforms.
  const texture = program.getUniformLocation('u_texture')
  const fadeAmount = program.getUniformLocation('u_fade_amount')

  expect(factor).toBeDefined()
  expect(texture).toBeDefined()
  expect(fadeAmount).toBeDefined()

  expect(() => program.getUniformLocation('non_existent')).toThrow()
})

test('uses a shader program', async () => {
  const gl = createWebGl2Context()

  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')

  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  // Trying to use an unlinked programn should throw.
  expect(() => program.use()).toThrow()

  await program.link()

  // It has been linked now, so this should not throw.
  program.use()
})

test('detaches and deletes shaders after linking and on failed link or destruct', async () => {
  const gl = createWebGl2Context()
  const deleteShaderSpy = vi.spyOn(gl, 'deleteShader')

  // Normal link detaches and deletes both shaders immediately.
  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)
  await program.link()

  expect(gl.getAttachedShaders(program.program)).toEqual([])
  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)
  expect(deleteShaderSpy).toHaveBeenCalledWith(vertexShader.shader)
  expect(deleteShaderSpy).toHaveBeenCalledWith(fragmentShader.shader)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  program.destruct()
  expect(gl.getError()).toBe(gl.NO_ERROR)

  // Failed link still detaches and deletes both shaders.
  const badVertex = new VertexShader(gl, 'void main) {}')
  const okFragment = new FragmentShader(gl, 'void main() {}')
  const badProgram = new ShaderProgram(gl, badVertex, okFragment)
  await expect(badProgram.link()).rejects.toThrow()
  expect(gl.isShader(badVertex.shader)).toBe(false)
  expect(gl.isShader(okFragment.shader)).toBe(false)
  badProgram.destruct()
  expect(gl.getError()).toBe(gl.NO_ERROR)

  // Destructing before linking also detaches and deletes both shaders.
  const unlinkedVertex = new VertexShader(gl, 'void main() {}')
  const unlinkedFragment = new FragmentShader(gl, 'void main() {}')
  const unlinkedProgram = new ShaderProgram(
    gl,
    unlinkedVertex,
    unlinkedFragment
  )
  unlinkedProgram.destruct()
  expect(gl.isShader(unlinkedVertex.shader)).toBe(false)
  expect(gl.isShader(unlinkedFragment.shader)).toBe(false)
  expect(gl.isProgram(unlinkedProgram.program)).toBe(false)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('shared shader stays alive until all attached programs have linked', async () => {
  const gl = createWebGl2Context()
  const sharedVertex = new VertexShader(gl, 'void main() {}')
  const fragmentA = new FragmentShader(gl, 'void main() {}')
  const fragmentB = new FragmentShader(gl, 'void main() {}')

  const programA = new ShaderProgram(gl, sharedVertex, fragmentA)
  const programB = new ShaderProgram(gl, sharedVertex, fragmentB)

  await programA.link()
  // fragmentA is deleted, but sharedVertex must remain alive for programB.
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
  const origCreateShader = gl.createShader.bind(gl)
  vi.spyOn(gl, 'createShader').mockImplementation(type => {
    const shader = origCreateShader(type)
    if (shader) createdShaders.push(shader)
    return shader
  })

  const programs = await GeographicPrograms.create(gl, {
    variantName: 'mercator',
    vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);return result;}
vec4 projectTile(vec2 p,vec2 rawPos) {vec4 result=u_projection_matrix*vec4(p,0.0,1.0);if (rawPos.y <-32767.5 || rawPos.y > 32766.5) {result.z=-10000000.0;}return result;}`,
    define: '#define PROJECTION_MERCATOR'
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
  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  const COMPLETION_STATUS_KHR = 0x91b1
  const origGetExtension = gl.getExtension.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) => {
    if (name === 'KHR_parallel_shader_compile') {
      return { COMPLETION_STATUS_KHR }
    }
    return origGetExtension(name)
  })

  let polls = 0
  let contextLost = false
  vi.spyOn(gl, 'isContextLost').mockImplementation(() => contextLost)
  const origGetProgramParameter = gl.getProgramParameter.bind(gl)
  vi.spyOn(gl, 'getProgramParameter').mockImplementation((prog, pname) => {
    if (pname === COMPLETION_STATUS_KHR) {
      polls++
      if (polls >= 2) {
        contextLost = true
        return null
      }
      return false
    }
    return origGetProgramParameter(prog, pname)
  })

  await expect(program.link()).rejects.toThrow(/context was lost/i)
  expect(polls).toBe(2)
  program.destruct()
})

test('waitForLinking rejects cleanly if program is destroyed while polling', async () => {
  const gl = createWebGl2Context()
  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  const COMPLETION_STATUS_KHR = 0x91b1
  const origGetExtension = gl.getExtension.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) => {
    if (name === 'KHR_parallel_shader_compile') {
      return { COMPLETION_STATUS_KHR }
    }
    return origGetExtension(name)
  })
  const origGetProgramParameter = gl.getProgramParameter.bind(gl)
  vi.spyOn(gl, 'getProgramParameter').mockImplementation((prog, pname) => {
    if (pname === COMPLETION_STATUS_KHR) return false
    return origGetProgramParameter(prog, pname)
  })

  const linkPromise = program.link()
  program.destruct()

  await expect(linkPromise).rejects.toThrow(/destroyed/i)
  expect(gl.isShader(vertexShader.shader)).toBe(false)
  expect(gl.isShader(fragmentShader.shader)).toBe(false)
})

test('link rejects cleanly if program is destroyed before microtask resumes without KHR_parallel_shader_compile', async () => {
  const gl = createWebGl2Context()
  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  const origGetExtension = gl.getExtension.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) => {
    if (name === 'KHR_parallel_shader_compile') return null
    return origGetExtension(name)
  })

  const linkPromise = program.link()
  program.destruct()

  await expect(linkPromise).rejects.toThrow(/destroyed/i)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  expect(() => program.use()).toThrow()
})

test('concurrent link() calls share the in-flight link promise', async () => {
  const gl = createWebGl2Context()
  const vertexShader = new VertexShader(gl, 'void main() {}')
  const fragmentShader = new FragmentShader(gl, 'void main() {}')
  const program = new ShaderProgram(gl, vertexShader, fragmentShader)

  const COMPLETION_STATUS_KHR = 0x91b1
  const origGetExtension = gl.getExtension.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) => {
    if (name === 'KHR_parallel_shader_compile') {
      return { COMPLETION_STATUS_KHR }
    }
    return origGetExtension(name)
  })
  const linkSpy = vi.spyOn(gl, 'linkProgram')
  let polls = 0
  const origGetProgramParameter = gl.getProgramParameter.bind(gl)
  vi.spyOn(gl, 'getProgramParameter').mockImplementation((prog, pname) => {
    if (pname === COMPLETION_STATUS_KHR) {
      polls++
      return polls >= 2
    }
    return origGetProgramParameter(prog, pname)
  })

  await Promise.all([program.link(), program.link()])
  expect(linkSpy).toHaveBeenCalledTimes(1)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  program.destruct()
})
