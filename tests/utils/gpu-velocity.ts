import { expect } from 'vite-plus/test'
import {
  RegularVelocityChunk,
  setVelocityGridUniforms,
  type RegularGrid,
  type VelocityTextureEncoding
} from '@/geographic/regular-velocity-chunk'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import isMissingVelocity from '../../src/shaders/is_missing_velocity.glsl?raw'
import sampleVelocity from '../../src/shaders/sample_velocity.glsl?raw'
import { createWebGl2Context } from '../utils'

export type Sample = [number, number] | null

interface GpuSampleResult {
  velocity: Sample
  hasVelocity: boolean
  fetchCount: number
}

export interface TextureSource {
  grid: RegularGrid
  wraps: boolean
  encoding: VelocityTextureEncoding
  createTexture: (gl: WebGL2RenderingContext) => WebGLTexture
}

interface GpuSampler {
  sample: (
    source: RegularVelocityChunk | TextureSource,
    positions: [number, number][]
  ) => GpuSampleResult[]
  destruct: () => void
}

/**
 * Creates a reusable GPU harness that evaluates `sample_velocity` and
 * `has_velocity` while counting the exact number of `texelFetch` calls
 * executed inside `sample_velocity`.
 */
export async function createGpuSampler(): Promise<GpuSampler> {
  const gl = createWebGl2Context()
  if (!gl.getExtension('EXT_color_buffer_float')) {
    throw new Error('EXT_color_buffer_float is required for this test.')
  }

  const vertex = new VertexShader(
    gl,
    `#version 300 es
    void main() {
      vec2 corners[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
      gl_Position = vec4(corners[gl_VertexID], 0.0, 1.0);
    }`
  )
  const fragment = new FragmentShader(
    gl,
    `#version 300 es
    precision highp float;
    precision highp int;
    int g_fetch_count = 0;
    vec4 counted_texel_fetch(highp sampler2D s, ivec2 p, int lod) {
      g_fetch_count++;
      return texelFetch(s, p, lod);
    }
    #define texelFetch counted_texel_fetch
    ${isMissingVelocity}
    ${sampleVelocity}
    #undef texelFetch
    uniform sampler2D u_positions;
    uniform highp sampler2D u_values;
    uniform VelocityGrid u_grid;
    out vec4 color;
    void main() {
      vec2 lonlat = radians(texelFetch(u_positions, ivec2(gl_FragCoord.x, 0), 0).xy);
      g_fetch_count = 0;
      vec2 velocity;
      bool valid = sample_velocity(u_values, u_grid, lonlat, velocity);
      int fetches = g_fetch_count;
      bool has = has_velocity(u_values, u_grid, lonlat);
      float flags = (valid ? 1.0 : 0.0) + (has ? 2.0 : 0.0);
      color = vec4(velocity, flags, float(fetches));
    }`
  )
  const program = new ShaderProgram(gl, vertex, fragment)
  await program.link()
  const framebuffer = gl.createFramebuffer()
  if (!framebuffer) throw new Error('Failed to create framebuffer.')

  const sample = (
    source: RegularVelocityChunk | TextureSource,
    positions: [number, number][]
  ): GpuSampleResult[] => {
    const count = positions.length
    program.use()

    const positionTexture = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, positionTexture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, count, 1)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      count,
      1,
      gl.RG,
      gl.FLOAT,
      Float32Array.from(positions.flat())
    )

    const valueTexture = source.createTexture(gl)

    const target = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, target)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, count, 1)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      target,
      0
    )
    expect(gl.checkFramebufferStatus(gl.FRAMEBUFFER)).toBe(
      gl.FRAMEBUFFER_COMPLETE
    )

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, positionTexture)
    gl.uniform1i(program.getUniformLocation('u_positions'), 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, valueTexture)
    gl.uniform1i(program.getUniformLocation('u_values'), 1)
    if (source instanceof RegularVelocityChunk) {
      source.setUniforms(program, 'u_grid')
    } else {
      setVelocityGridUniforms(
        program,
        'u_grid',
        source.grid,
        source.wraps,
        source.encoding
      )
    }

    gl.viewport(0, 0, count, 1)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    const pixels = new Float32Array(4 * count)
    gl.readPixels(0, 0, count, 1, gl.RGBA, gl.FLOAT, pixels)
    expect(gl.getError()).toBe(gl.NO_ERROR)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.deleteTexture(positionTexture)
    gl.deleteTexture(valueTexture)
    gl.deleteTexture(target)

    return positions.map((_, i) => {
      const flags = Math.round(pixels[4 * i + 2] as number)
      const valid = (flags & 1) !== 0
      const hasVelocity = (flags & 2) !== 0
      return {
        velocity: valid
          ? [pixels[4 * i] as number, pixels[4 * i + 1] as number]
          : null,
        hasVelocity,
        fetchCount: Math.round(pixels[4 * i + 3] as number)
      }
    })
  }

  return {
    sample,
    destruct: () => {
      program.destruct()
      gl.deleteFramebuffer(framebuffer)
    }
  }
}

export async function sampleOnGpuWithCounts(
  source: RegularVelocityChunk | TextureSource,
  positions: [number, number][]
): Promise<GpuSampleResult[]> {
  const sampler = await createGpuSampler()
  try {
    return sampler.sample(source, positions)
  } finally {
    sampler.destruct()
  }
}
