import type { ProjectionUniformData } from './programs'
import fullscreenVertexShaderSource from '../shaders/geo_fullscreen.vert.glsl'
import spawnMaskFragmentShaderSource from '../shaders/geo_spawn_mask.frag.glsl'
import spawnReduceFragmentShaderSource from '../shaders/geo_spawn_reduce.frag.glsl'

import { FragmentShader, VertexShader } from '../utils/shader'
import { FieldProgram } from '../utils/field-program'
import { withGeographicFieldDefines } from './blended-shaders'
import { ShaderProgram, bindTexture } from '../utils/shader-program'

const SPAWN_MATRIX_SCRATCH = new Float32Array(16)
const SPAWN_PLANE_SCRATCH = new Float32Array(4)

/** Use the same inverse projection for the wet mask, respawns and density. */
export function setSpawnProjection(
  program: ShaderProgram,
  data: ProjectionUniformData
) {
  const gl = program.gl
  // Match MapLibre's threshold for the unmixed globe projection.
  const globe = data.projectionTransition > 0.999
  gl.uniform1i(program.getUniformLocation('u_spawn_globe'), globe ? 1 : 0)
  if (!globe) return
  SPAWN_MATRIX_SCRATCH.set(data.mainMatrix)
  gl.uniformMatrix4fv(
    program.getUniformLocation('u_spawn_matrix'),
    false,
    SPAWN_MATRIX_SCRATCH
  )
  const px = data.clippingPlane[0] ?? 0
  const py = data.clippingPlane[1] ?? 0
  const pz = data.clippingPlane[2] ?? 0
  const pw = data.clippingPlane[3] ?? 0
  const len = Math.hypot(px, py, pz)
  const invLen = len > 0 ? 1 / len : 1
  SPAWN_PLANE_SCRATCH[0] = px * invLen
  SPAWN_PLANE_SCRATCH[1] = py * invLen
  SPAWN_PLANE_SCRATCH[2] = pz * invLen
  SPAWN_PLANE_SCRATCH[3] = pw * invLen
  gl.uniform4fv(
    program.getUniformLocation('u_spawn_plane'),
    SPAWN_PLANE_SCRATCH
  )
}

const DEFAULT_PYRAMID_SIZE = 256

/**
 * GPU-built screen-space importance pyramid for geographic particle spawning.
 *
 * Evaluates velocity validity directly against the GPU velocity texture at
 * 2×2 sub-samples per cell (e.g. 512×512 effective coverage for a 256×256
 * pyramid), then reduces the resulting integer weights down to a 1×1 root.
 * `geo_particle.vert.glsl` descends this pyramid in O(log N) to place particles
 * uniformly across wet areas — including narrow estuaries, rivers, and harbours
 * far smaller than a single cell of the coarse geometric spawn table — with no
 * CPU velocity sampling and no GPU readback.
 */
export class SpawnPyramid {
  readonly size: number
  readonly levels: number

  private readonly gl: WebGL2RenderingContext
  private maskProgram: FieldProgram | null = null
  private reduceProgram: ShaderProgram | null = null
  private pyramidTexture: WebGLTexture | null = null
  private tempTexture: WebGLTexture | null = null
  private pyramidFbos: WebGLFramebuffer[] = []
  private tempFbo: WebGLFramebuffer | null = null
  private emptyVao: WebGLVertexArrayObject | null = null

  constructor(gl: WebGL2RenderingContext, size = DEFAULT_PYRAMID_SIZE) {
    if (!Number.isInteger(size) || size < 2 || (size & (size - 1)) !== 0) {
      throw new Error('Spawn pyramid size must be a power of two >= 2.')
    }
    this.gl = gl
    this.size = size
    this.levels = Math.round(Math.log2(size)) + 1
  }

  get texture(): WebGLTexture | null {
    return this.pyramidTexture
  }

  async initialise(): Promise<void> {
    const gl = this.gl
    const createMask = (source: string) =>
      new ShaderProgram(
        gl,
        new VertexShader(gl, fullscreenVertexShaderSource),
        new FragmentShader(gl, source)
      )
    const maskProgram = new FieldProgram((isMultiGrid, isBlended) =>
      createMask(
        withGeographicFieldDefines(
          spawnMaskFragmentShaderSource,
          isMultiGrid,
          isBlended
        )
      )
    )
    const reduceProgram = new ShaderProgram(
      gl,
      new VertexShader(gl, fullscreenVertexShaderSource),
      new FragmentShader(gl, spawnReduceFragmentShaderSource)
    )
    try {
      await Promise.all([maskProgram.link(false, false), reduceProgram.link()])
    } catch (error) {
      maskProgram.destruct()
      reduceProgram.destruct()
      throw error
    }
    this.maskProgram = maskProgram
    this.reduceProgram = reduceProgram

    const pyramidTexture = gl.createTexture()
    if (pyramidTexture === null) {
      throw new Error('Failed to create spawn pyramid texture.')
    }
    gl.bindTexture(gl.TEXTURE_2D, pyramidTexture)
    gl.texStorage2D(gl.TEXTURE_2D, this.levels, gl.R32UI, this.size, this.size)
    gl.texParameteri(
      gl.TEXTURE_2D,
      gl.TEXTURE_MIN_FILTER,
      gl.NEAREST_MIPMAP_NEAREST
    )
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, this.levels - 1)
    this.pyramidTexture = pyramidTexture

    const tempSize = this.size >> 1
    const tempTexture = gl.createTexture()
    if (tempTexture === null) {
      throw new Error('Failed to create spawn pyramid scratch texture.')
    }
    gl.bindTexture(gl.TEXTURE_2D, tempTexture)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32UI, tempSize, tempSize)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.tempTexture = tempTexture

    this.pyramidFbos = []
    for (let level = 0; level < this.levels; level++) {
      const fbo = gl.createFramebuffer()
      if (fbo === null) {
        throw new Error('Failed to create spawn pyramid framebuffer.')
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        pyramidTexture,
        level
      )
      if (
        level === 0 &&
        gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
      ) {
        throw new Error('Spawn pyramid framebuffer is not complete.')
      }
      this.pyramidFbos.push(fbo)
    }

    const tempFbo = gl.createFramebuffer()
    if (tempFbo === null) {
      throw new Error('Failed to create spawn pyramid scratch framebuffer.')
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, tempFbo)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      tempTexture,
      0
    )
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Spawn pyramid scratch framebuffer is not complete.')
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.tempFbo = tempFbo

    const emptyVao = gl.createVertexArray()
    if (emptyVao === null) {
      throw new Error('Failed to create spawn pyramid vertex array.')
    }
    this.emptyVao = emptyVao
  }

  /** Whether {@link update} can run for this kind of field. */
  isReady(isMultiGrid: boolean, isBlended = false): boolean {
    return !!this.maskProgram?.get(isMultiGrid, isBlended)
  }

  /** Compiles the wet-mask program for the requested field variant. */
  async prepareVariant(isMultiGrid: boolean, isBlended = false): Promise<void> {
    await this.maskProgram?.link(isMultiGrid, isBlended)
  }

  /** Rebuilds the wet-mask level 0 and reduces it up to the 1×1 root. */
  update(
    bindVelocity: (program: ShaderProgram) => void,
    spawnTableTexture: WebGLTexture,
    spawnTableWidth: number,
    spawnTableHeight: number,
    projection: ProjectionUniformData,
    isMultiGrid = false,
    isBlended = false
  ): void {
    const gl = this.gl
    const maskProgram = this.maskProgram?.get(isMultiGrid, isBlended)
    const reduceProgram = this.reduceProgram
    const pyramidTexture = this.pyramidTexture
    const tempFbo = this.tempFbo
    const level0Fbo = this.pyramidFbos[0]
    if (
      !maskProgram ||
      !reduceProgram ||
      !pyramidTexture ||
      !tempFbo ||
      !level0Fbo
    ) {
      return
    }

    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.disable(gl.RASTERIZER_DISCARD)
    gl.colorMask(true, true, true, true)
    gl.bindVertexArray(this.emptyVao)

    // Pass 0: evaluate wet mask at full pyramid resolution into level 0.
    gl.bindFramebuffer(gl.FRAMEBUFFER, level0Fbo)
    gl.viewport(0, 0, this.size, this.size)
    maskProgram.use()
    setSpawnProjection(maskProgram, projection)
    bindTexture(maskProgram, 'u_spawn_table', 1, spawnTableTexture)
    bindVelocity(maskProgram)
    gl.uniform2i(
      maskProgram.getUniformLocation('u_spawn_table_size'),
      spawnTableWidth,
      spawnTableHeight
    )
    gl.uniform1i(maskProgram.getUniformLocation('u_pyramid_size'), this.size)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    // Passes 1..levels-1: 2×2 sum reduction via scratch FBO + blit to avoid
    // WebGL2 texture feedback loops on the same mipmapped texture.
    reduceProgram.use()
    const sourceLevelLocation =
      reduceProgram.getUniformLocation('u_source_level')
    for (let level = 1; level < this.levels; level++) {
      const levelSize = this.size >> level
      const targetFbo = this.pyramidFbos[level]
      if (!targetFbo) break

      gl.bindFramebuffer(gl.FRAMEBUFFER, tempFbo)
      gl.viewport(0, 0, levelSize, levelSize)
      bindTexture(reduceProgram, 'u_pyramid', 0, pyramidTexture)
      gl.uniform1i(sourceLevelLocation, level - 1)
      gl.drawArrays(gl.TRIANGLES, 0, 3)

      // Unbind pyramidTexture before attaching its mip level as DRAW_FRAMEBUFFER.
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, null)

      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, tempFbo)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, targetFbo)
      gl.blitFramebuffer(
        0,
        0,
        levelSize,
        levelSize,
        0,
        0,
        levelSize,
        levelSize,
        gl.COLOR_BUFFER_BIT,
        gl.NEAREST
      )
    }

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
    gl.bindVertexArray(null)
  }

  destruct(): void {
    const gl = this.gl
    this.maskProgram?.destruct()
    this.reduceProgram?.destruct()
    this.maskProgram = null
    this.reduceProgram = null
    for (const fbo of this.pyramidFbos) gl.deleteFramebuffer(fbo)
    this.pyramidFbos = []
    gl.deleteFramebuffer(this.tempFbo)
    this.tempFbo = null
    gl.deleteTexture(this.pyramidTexture)
    this.pyramidTexture = null
    gl.deleteTexture(this.tempTexture)
    this.tempTexture = null
    gl.deleteVertexArray(this.emptyVao)
    this.emptyVao = null
  }
}
