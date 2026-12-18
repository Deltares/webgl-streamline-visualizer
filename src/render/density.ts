import type { BoundingBoxScaling } from './final'
import fullscreen from '../shaders/geo_fullscreen.vert.glsl'
import countVertex from '../shaders/density_count.vert.glsl'
import countFragment from '../shaders/density_count.frag.glsl'
import areaFragment from '../shaders/density_area.frag.glsl'
import totalFragment from '../shaders/density_total.frag.glsl'
import feedbackFragment from '../shaders/density_feedback.frag.glsl'
import heatFragment from '../shaders/density_heat.frag.glsl'
import { FragmentShader, VertexShader } from '../utils/shader'
import { ShaderProgram, bindTexture } from '../utils/shader-program'

export function countProgram(
  gl: WebGL2RenderingContext,
  prelude = '#version 300 es\n'
) {
  return new ShaderProgram(
    gl,
    new VertexShader(gl, prelude + countVertex),
    new FragmentShader(gl, countFragment)
  )
}

export function bindDensity(program: ShaderProgram, texture?: WebGLTexture) {
  program.gl.uniform1i(
    program.getUniformLocation('u_adaptive_density'),
    texture ? 1 : 0
  )
  if (texture) bindTexture(program, 'u_density', 3, texture)
  else program.gl.uniform1i(program.getUniformLocation('u_density'), 0)
}

const ZERO_CLEAR = new Float32Array(4)

function target(gl: WebGL2RenderingContext, width: number, height: number) {
  const texture = gl.createTexture()
  const fbo = gl.createFramebuffer()
  if (!texture || !fbo) {
    gl.deleteTexture(texture)
    gl.deleteFramebuffer(fbo)
    throw new Error('Failed to allocate particle density grid')
  }
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0
  )
  const complete =
    gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
  gl.bindTexture(gl.TEXTURE_2D, null)
  if (!complete) {
    gl.deleteFramebuffer(fbo)
    gl.deleteTexture(texture)
    throw new Error('Particle density framebuffer is not complete')
  }
  return { texture, fbo }
}

/** Four additive byte counters per cell, partitioned by particle id. */
export class DensityGrid {
  private readonly area: ShaderProgram
  private readonly total: ShaderProgram
  private readonly feedback: ShaderProgram
  private readonly heat: ShaderProgram
  readonly planar: ShaderProgram | null
  private readonly vao: WebGLVertexArrayObject | null
  private grids: ReturnType<typeof target>[] = []
  private width = 0
  private height = 0
  private elapsed = 0
  private fresh = true
  private coverage = 1
  private measureCoverage = true
  private pending: {
    buffer: WebGLBuffer
    fence: WebGLSync
    cells: number
  } | null = null
  constructor(
    private readonly gl: WebGL2RenderingContext,
    geographic = false
  ) {
    const pass = (source: string) =>
      new ShaderProgram(
        gl,
        new VertexShader(gl, fullscreen),
        new FragmentShader(gl, source)
      )
    this.area = pass(
      geographic
        ? areaFragment.replace(
            '#version 300 es',
            '#version 300 es\n#define GEOGRAPHIC'
          )
        : areaFragment
    )
    this.total = pass(totalFragment)
    this.feedback = pass(feedbackFragment)
    this.heat = pass(heatFragment)
    this.planar = geographic ? null : countProgram(gl)
    this.vao = gl.createVertexArray()
  }
  async initialise() {
    await Promise.all(
      [this.area, this.total, this.feedback, this.heat, this.planar].map(
        p => p?.link() ?? Promise.resolve()
      )
    )
  }
  reset() {
    this.cancelMeasurement()
    this.coverage = 1
    this.measureCoverage = true
    this.fresh = true
  }

  private cancelMeasurement() {
    if (!this.pending) return
    this.gl.deleteSync(this.pending.fence)
    this.gl.deleteBuffer(this.pending.buffer)
    this.pending = null
  }

  // Read only the packed 1x1 area sum. Never wait for the GPU on the render thread.
  private queueCoverage() {
    const gl = this.gl
    const buffer = gl.createBuffer()
    if (!buffer) return
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 4, gl.STREAM_READ)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0)
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
    gl.flush()
    if (fence) this.pending = { buffer, fence, cells: this.width * this.height }
    else gl.deleteBuffer(buffer)
    this.measureCoverage = false
  }

  private pollCoverage() {
    if (!this.pending) return
    const gl = this.gl
    const { buffer, fence, cells } = this.pending
    const status = gl.clientWaitSync(fence, 0, 0)
    if (status === gl.TIMEOUT_EXPIRED) return
    if (status !== gl.WAIT_FAILED) {
      const bytes = new Uint8Array(4)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer)
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, bytes)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      const sum = bytes[0]! + 256 * bytes[1]! + 65536 * bytes[2]!
      this.coverage = sum > 0 ? sum / (255 * cells) : 1
    }
    this.cancelMeasurement()
  }
  get texture() {
    return this.fresh ? undefined : this.grids[3]?.texture
  }
  private release() {
    for (const grid of this.grids) {
      this.gl.deleteTexture(grid.texture)
      this.gl.deleteFramebuffer(grid.fbo)
    }
    this.grids = []
  }
  destruct() {
    this.cancelMeasurement()
    this.release()
    this.gl.deleteVertexArray(this.vao)
    for (const p of [
      this.area,
      this.total,
      this.feedback,
      this.heat,
      this.planar
    ])
      p?.destruct()
  }
  update(
    dt: number,
    w: number,
    h: number,
    n: number,
    buffer: WebGLBuffer,
    count: ShaderProgram,
    setupArea: (p: ShaderProgram) => void,
    draw: () => void
  ): boolean {
    if (w <= 0 || h <= 0) return false
    this.elapsed += dt
    if (!this.fresh && this.elapsed < 1 / 30) return false
    const gl = this.gl
    const previousFramebuffer = gl.getParameter(
      gl.FRAMEBUFFER_BINDING
    ) as WebGLFramebuffer | null
    this.pollCoverage()
    // Target 30 centres per fully wet cell, even for a small regional field.
    const cells = Math.max(16, n / (30 * this.coverage))
    const width = Math.min(
      128,
      Math.max(4, Math.round(Math.sqrt((cells * w) / h)))
    )
    const height = Math.min(
      128,
      Math.max(4, Math.round(Math.sqrt((cells * h) / w)))
    )
    if (width !== this.width || height !== this.height) {
      const next: ReturnType<typeof target>[] = []
      try {
        next.push(
          target(gl, width, height),
          target(gl, 1, 1),
          target(gl, width, height),
          target(gl, width, height)
        )
      } catch (error) {
        for (const grid of next) {
          gl.deleteTexture(grid.texture)
          gl.deleteFramebuffer(grid.fbo)
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
        throw error
      }
      this.release()
      this.width = width
      this.height = height
      this.grids = next
      this.fresh = true
    }
    const area = this.grids[0]!,
      total = this.grids[1]!,
      counts = this.grids[2]!,
      feedback = this.grids[3]!
    gl.bindVertexArray(this.vao)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.colorMask(true, true, true, true)
    if (this.fresh) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, area.fbo)
      gl.viewport(0, 0, width, height)
      this.area.use()
      gl.uniform2f(this.area.getUniformLocation('u_size'), width, height)
      gl.uniform1i(this.area.getUniformLocation('u_samples'), 8)
      setupArea(this.area)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindFramebuffer(gl.FRAMEBUFFER, total.fbo)
      gl.viewport(0, 0, 1, 1)
      this.total.use()
      bindTexture(this.total, 'u_area', 0, area.texture)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      if (this.measureCoverage) this.queueCoverage()
    }
    gl.viewport(0, 0, width, height)
    gl.bindFramebuffer(gl.FRAMEBUFFER, counts.fbo)
    gl.clearBufferfv(gl.COLOR, 0, ZERO_CLEAR)
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, gl.ONE)
    count.use()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0)
    draw()
    gl.disableVertexAttribArray(0)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, feedback.fbo)
    this.feedback.use()
    bindTexture(this.feedback, 'u_counts', 0, counts.texture)
    bindTexture(this.feedback, 'u_area', 1, area.texture)
    bindTexture(this.feedback, 'u_total', 2, total.texture)
    gl.uniform1f(this.feedback.getUniformLocation('u_budget'), n)
    gl.blendColor(0, 0, 0, this.fresh ? 1 : 1 - Math.exp(-this.elapsed / 0.3))
    gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.disable(gl.BLEND)
    gl.blendColor(0, 0, 0, 0)
    gl.blendFunc(gl.ONE, gl.ZERO)
    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
    gl.viewport(0, 0, w, h)
    this.fresh = false
    this.elapsed = 0
    return true
  }
  overlay(w: number, h: number, bounds?: BoundingBoxScaling) {
    const gl = this.gl
    if (w <= 0 || h <= 0 || !this.texture) return
    gl.bindVertexArray(this.vao)
    this.heat.use()
    bindTexture(this.heat, 'u_feedback', 0, this.texture)
    gl.uniform2f(this.heat.getUniformLocation('u_viewport'), w, h)
    gl.uniform4f(
      this.heat.getUniformLocation('u_bounds'),
      bounds?.scaleX ?? 1,
      bounds?.scaleY ?? 1,
      bounds?.offsetX ?? 0,
      bounds?.offsetY ?? 0
    )
    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA
    )
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.disable(gl.BLEND)
    gl.bindVertexArray(null)
  }
}
