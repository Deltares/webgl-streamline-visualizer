import fullscreenVertexShaderSource from '../shaders/geo_fullscreen.vert.glsl'
import perimeterBlocksFragmentShaderSource from '../shaders/perimeter_blocks.frag.glsl'
import perimeterTreeFragmentShaderSource from '../shaders/perimeter_tree.frag.glsl'

import { FragmentShader, VertexShader } from '../utils/shader'
import { ShaderProgram, bindTexture } from '../utils/shader-program'

export const PERIMETER_BINS = 512
export const PERIMETER_BLOCKS = 16

function createUintTarget(
  gl: WebGL2RenderingContext,
  internalFormat: number,
  width: number,
  height: number,
  label: string
): { texture: WebGLTexture; fbo: WebGLFramebuffer } {
  const texture = gl.createTexture()
  const fbo = gl.createFramebuffer()
  if (texture === null || fbo === null) {
    gl.deleteTexture(texture)
    gl.deleteFramebuffer(fbo)
    throw new Error(`Failed to allocate ${label}.`)
  }
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, width, height)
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
    throw new Error(`${label} framebuffer is not complete.`)
  }
  return { texture, fbo }
}

/**
 * GPU-built 1D binary sum tree over the four boundary sides (512 bins total,
 * 128 per side), storing IEEE 754 float32 subtree sums as bit-cast uint32
 * pairs in an RG32UI texture (WebGL2 core color-renderable, no extensions).
 *
 * Each row stores an independent tree (e.g. row 0 for box inflow seeding,
 * row 1 for upstream viewport buffering). Propagation shaders descend a row
 * in O(log N) = 9 texelFetches with uniform control flow.
 */
export class PerimeterTree {
  readonly rows: number
  private readonly gl: WebGL2RenderingContext
  private blocksProgram: ShaderProgram | null = null
  private treeProgram: ShaderProgram | null = null
  private weightsTexture: WebGLTexture | null = null
  private weightsFbo: WebGLFramebuffer | null = null
  private blocksTexture: WebGLTexture | null = null
  private blocksFbo: WebGLFramebuffer | null = null
  private treeTexture: WebGLTexture | null = null
  private treeFbo: WebGLFramebuffer | null = null
  private emptyVao: WebGLVertexArrayObject | null = null

  constructor(gl: WebGL2RenderingContext, rows: number) {
    this.gl = gl
    this.rows = rows
  }

  get texture(): WebGLTexture | null {
    return this.treeTexture
  }

  async initialise(): Promise<void> {
    const gl = this.gl
    const previousFramebuffer = gl.getParameter(
      gl.FRAMEBUFFER_BINDING
    ) as WebGLFramebuffer | null

    const blocksProgram = new ShaderProgram(
      gl,
      new VertexShader(gl, fullscreenVertexShaderSource),
      new FragmentShader(gl, perimeterBlocksFragmentShaderSource)
    )
    const treeProgram = new ShaderProgram(
      gl,
      new VertexShader(gl, fullscreenVertexShaderSource),
      new FragmentShader(gl, perimeterTreeFragmentShaderSource)
    )

    try {
      await Promise.all([blocksProgram.link(), treeProgram.link()])
      this.blocksProgram = blocksProgram
      this.treeProgram = treeProgram

      const weights = createUintTarget(
        gl,
        gl.R32UI,
        PERIMETER_BINS,
        this.rows,
        'perimeter weights'
      )
      this.weightsTexture = weights.texture
      this.weightsFbo = weights.fbo

      const blocks = createUintTarget(
        gl,
        gl.R32UI,
        PERIMETER_BLOCKS,
        this.rows,
        'perimeter block sums'
      )
      this.blocksTexture = blocks.texture
      this.blocksFbo = blocks.fbo

      const tree = createUintTarget(
        gl,
        gl.RG32UI,
        PERIMETER_BINS,
        this.rows,
        'perimeter sum tree'
      )
      this.treeTexture = tree.texture
      this.treeFbo = tree.fbo

      // WebGL2 §4.1 guarantees texStorage2D zero-initializes texture storage,
      // so sampling before the first build safely observes a zero root sum.
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)

      const emptyVao = gl.createVertexArray()
      if (emptyVao === null) {
        throw new Error('Failed to create perimeter tree vertex array.')
      }
      this.emptyVao = emptyVao
    } catch (error) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
      blocksProgram.destruct()
      treeProgram.destruct()
      this.blocksProgram = null
      this.treeProgram = null
      this.destruct()
      throw error
    }
  }

  /**
   * Rebuilds one row of the 1D binary sum tree.
   *
   * `drawWeights` is called with the weights FBO bound, viewport & scissor set
   * to `(0, row, PERIMETER_BINS, 1)`, and `emptyVao` bound; it must issue the
   * draw call that writes the 512 float-bit uint32 leaf weights to row `row`.
   */
  updateRow(row: number, drawWeights: () => void): void {
    const gl = this.gl
    const blocksProgram = this.blocksProgram
    const treeProgram = this.treeProgram
    const weightsTexture = this.weightsTexture
    const weightsFbo = this.weightsFbo
    const blocksTexture = this.blocksTexture
    const blocksFbo = this.blocksFbo
    const treeFbo = this.treeFbo
    const emptyVao = this.emptyVao
    if (
      !blocksProgram ||
      !treeProgram ||
      !weightsTexture ||
      !weightsFbo ||
      !blocksTexture ||
      !blocksFbo ||
      !treeFbo ||
      !emptyVao
    ) {
      return
    }

    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.RASTERIZER_DISCARD)
    gl.colorMask(true, true, true, true)
    gl.enable(gl.SCISSOR_TEST)
    gl.bindVertexArray(emptyVao)

    // Pass 1: evaluate leaf weights for this row.
    gl.bindFramebuffer(gl.FRAMEBUFFER, weightsFbo)
    gl.viewport(0, row, PERIMETER_BINS, 1)
    gl.scissor(0, row, PERIMETER_BINS, 1)
    drawWeights()

    // Pass 2: sum blocks of 32 leaves into 16 block sums.
    gl.bindFramebuffer(gl.FRAMEBUFFER, blocksFbo)
    gl.viewport(0, row, PERIMETER_BLOCKS, 1)
    gl.scissor(0, row, PERIMETER_BLOCKS, 1)
    blocksProgram.use()
    bindTexture(blocksProgram, 'u_weights', 0, weightsTexture)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // Pass 3: populate all 511 internal nodes of the binary sum tree.
    gl.bindFramebuffer(gl.FRAMEBUFFER, treeFbo)
    gl.viewport(0, row, PERIMETER_BINS, 1)
    gl.scissor(0, row, PERIMETER_BINS, 1)
    treeProgram.use()
    bindTexture(treeProgram, 'u_weights', 0, weightsTexture)
    bindTexture(treeProgram, 'u_block_sums', 1, blocksTexture)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.disable(gl.SCISSOR_TEST)
    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  }

  destruct(): void {
    const gl = this.gl
    this.blocksProgram?.destruct()
    this.treeProgram?.destruct()
    this.blocksProgram = null
    this.treeProgram = null
    gl.deleteFramebuffer(this.weightsFbo)
    gl.deleteFramebuffer(this.blocksFbo)
    gl.deleteFramebuffer(this.treeFbo)
    this.weightsFbo = null
    this.blocksFbo = null
    this.treeFbo = null
    gl.deleteTexture(this.weightsTexture)
    gl.deleteTexture(this.blocksTexture)
    gl.deleteTexture(this.treeTexture)
    this.weightsTexture = null
    this.blocksTexture = null
    this.treeTexture = null
    gl.deleteVertexArray(this.emptyVao)
    this.emptyVao = null
  }
}
