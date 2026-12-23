import lookupVertexSource from '../shaders/curvilinear_lookup.vert.glsl'
import lookupFragmentSource from '../shaders/curvilinear_lookup.frag.glsl'
import dilateVertexSource from '../shaders/curvilinear_dilate.vert.glsl'
import dilateFragmentSource from '../shaders/curvilinear_dilate.frag.glsl'

import { FragmentShader, VertexShader } from '../utils/shader'
import { ShaderProgram, bindTexture } from '../utils/shader-program'
import { uploadTexture } from '../utils/textures'
import { LOOKUP_MARGIN, type CurvilinearGrid } from './curvilinear-velocity-field'
import { MISSING_FLOAT_SENTINEL } from './regular-velocity-chunk'

/** The GPU textures of a curvilinear grid; see `sample_curvilinear.glsl`. */
export interface CurvilinearGridTextures {
  readonly grid: CurvilinearGrid
  readonly corners: WebGLTexture
  readonly lookup: WebGLTexture
  /** Position of the lookup texture's corner, in degrees from (west, south). */
  readonly lookupOrigin: [number, number]
  /** Lookup texels per degree. */
  readonly lookupScale: [number, number]
}

const ATTRIBUTES = { a_local: 0 } as const
// Each pass grows the lookup by one texel. Lines and points already put every
// cell centre and quad edge within reach; two more texels cover the rest.
// They must fit in LOOKUP_MARGIN.
const NUM_DILATION_PASSES = 2

/**
 * Builds the textures of curvilinear grids.
 *
 * The lookup texture is a regular lon/lat raster of (column, row), made by
 * drawing the cell-centre mesh on the GPU. It only has to land near the right
 * quad; `sample_curvilinear.glsl` does the rest.
 */
export class CurvilinearLookupBuilder {
  private constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly meshProgram: ShaderProgram,
    private readonly dilateProgram: ShaderProgram
  ) {}

  static async create(
    gl: WebGL2RenderingContext
  ): Promise<CurvilinearLookupBuilder> {
    const programs: ShaderProgram[] = []
    try {
      const meshProgram = createProgram(
        gl,
        lookupVertexSource,
        lookupFragmentSource,
        ATTRIBUTES
      )
      programs.push(meshProgram)
      const dilateProgram = createProgram(
        gl,
        dilateVertexSource,
        dilateFragmentSource
      )
      programs.push(dilateProgram)
      await Promise.all([meshProgram.link(), dilateProgram.link()])
      return new CurvilinearLookupBuilder(gl, meshProgram, dilateProgram)
    } catch (error) {
      // This also cancels a link that is still pending.
      programs.forEach(program => program.destruct())
      throw error
    }
  }

  destruct(): void {
    this.meshProgram.destruct()
    this.dilateProgram.destruct()
  }

  /** Throws if this context cannot hold the grid's lookup texture. */
  checkSize({ lookupSize }: CurvilinearGrid): void {
    const { gl } = this
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    if (lookupSize > maxSize) {
      throw new Error(
        `The lookup size ${lookupSize} exceeds this context's maximum texture size of ${maxSize}.`
      )
    }
  }

  /**
   * Uploads a grid's coordinates and draws its lookup texture.
   *
   * This changes GL state, and MapLibre tracks its own: call it during a
   * custom layer's `render`, not from outside a frame.
   */
  build(grid: CurvilinearGrid): CurvilinearGridTextures {
    const gl = this.gl
    if (!gl.getExtension('EXT_color_buffer_float')) {
      throw new Error(
        'Curvilinear velocity fields require the EXT_color_buffer_float extension.'
      )
    }
    this.checkSize(grid)
    const { nx, ny, west, east, south, north, lookupSize } = grid

    // Both the texels of the corners texture and the vertices of the mesh.
    // Cells outside every quad are left out, or the points drawn for them would
    // count as part of the mesh.
    const numCells = nx * ny
    const corners = new Float32Array(2 * numCells)
    for (let i = 0; i < numCells; i++) {
      const isCorner = isQuadCorner(grid, i)
      corners[2 * i] = isCorner
        ? (grid.lon[i] as number) - west
        : MISSING_FLOAT_SENTINEL
      corners[2 * i + 1] = isCorner
        ? (grid.lat[i] as number) - south
        : MISSING_FLOAT_SENTINEL
    }
    // First, so that a failed upload leaves nothing else behind.
    const cornersTexture = uploadTexture(gl, gl.NEAREST, corners, nx, ny)

    const scale = (span: number) =>
      (lookupSize - 2 * LOOKUP_MARGIN) / Math.max(span, 1e-9)
    const lookupScale: [number, number] = [
      scale(east - west),
      scale(north - south)
    ]
    const lookupOrigin: [number, number] = [
      -LOOKUP_MARGIN / lookupScale[0],
      -LOOKUP_MARGIN / lookupScale[1]
    ]

    const framebuffer = gl.getParameter(
      gl.FRAMEBUFFER_BINDING
    ) as WebGLFramebuffer | null
    const viewport = gl.getParameter(gl.VIEWPORT) as Int32Array
    const enabled = [
      gl.BLEND,
      gl.DEPTH_TEST,
      gl.STENCIL_TEST,
      gl.CULL_FACE,
      gl.SCISSOR_TEST
    ].filter(capability => {
      const isEnabled = gl.isEnabled(capability)
      gl.disable(capability)
      return isEnabled
    })
    gl.colorMask(true, true, true, true)
    gl.viewport(0, 0, lookupSize, lookupSize)

    const target = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    let lookup = createLookupTexture(gl, lookupSize)
    let scratch = createLookupTexture(gl, lookupSize)
    const attach = (texture: WebGLTexture) =>
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        texture,
        0
      )

    attach(lookup)
    gl.clearBufferfv(gl.COLOR, 0, [
      MISSING_FLOAT_SENTINEL,
      MISSING_FLOAT_SENTINEL,
      0,
      1
    ])
    this.drawMesh(grid, corners, cornersTexture, lookupOrigin, lookupScale)

    gl.useProgram(this.dilateProgram.program)
    const emptyVertexArray = gl.createVertexArray()
    gl.bindVertexArray(emptyVertexArray)
    for (let pass = 0; pass < NUM_DILATION_PASSES; pass++) {
      attach(scratch)
      bindTexture(this.dilateProgram, 'u_lookup', 0, lookup)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gl.bindTexture(gl.TEXTURE_2D, null)
      const previous = lookup
      lookup = scratch
      scratch = previous
    }

    gl.bindVertexArray(null)
    gl.deleteVertexArray(emptyVertexArray)
    gl.deleteTexture(scratch)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.deleteFramebuffer(target)
    gl.viewport(viewport[0]!, viewport[1]!, viewport[2]!, viewport[3]!)
    enabled.forEach(capability => gl.enable(capability))
    gl.useProgram(null)

    return {
      grid,
      corners: cornersTexture,
      lookup,
      lookupOrigin,
      lookupScale
    }
  }

  private drawMesh(
    grid: CurvilinearGrid,
    corners: Float32Array,
    cornersTexture: WebGLTexture,
    lookupOrigin: [number, number],
    lookupScale: [number, number]
  ): void {
    const gl = this.gl
    const { nx, ny, lookupSize } = grid
    const program = this.meshProgram
    program.use()
    gl.uniform2f(program.getUniformLocation('u_lookup_origin'), ...lookupOrigin)
    gl.uniform2f(program.getUniformLocation('u_lookup_scale'), ...lookupScale)
    gl.uniform2f(
      program.getUniformLocation('u_lookup_size'),
      lookupSize,
      lookupSize
    )
    gl.uniform1i(program.getUniformLocation('u_num_columns'), nx)
    bindTexture(program, 'u_corners', 0, cornersTexture)

    const vertexArray = gl.createVertexArray()
    gl.bindVertexArray(vertexArray)
    const vertexBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(ATTRIBUTES.a_local)
    gl.vertexAttribPointer(ATTRIBUTES.a_local, 2, gl.FLOAT, false, 0, 0)

    const indexBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
    // Quads smaller than a texel can miss every texel centre, so first draw
    // lines and points, which always leave a seed nearby. Triangles come last,
    // and win where they cover a texel.
    const indices = new Uint32Array(
      Math.max(6 * grid.numQuads, maxLineIndices(grid))
    )
    const draw = (mode: number, count: number) => {
      gl.bufferData(
        gl.ELEMENT_ARRAY_BUFFER,
        indices.subarray(0, count),
        gl.STREAM_DRAW
      )
      gl.drawElements(mode, count, gl.UNSIGNED_INT, 0)
    }
    draw(gl.LINES, fillLines(grid, indices))
    // The vertex shader drops the cells outside every quad.
    gl.drawArrays(gl.POINTS, 0, nx * ny)
    draw(gl.TRIANGLES, fillTriangles(grid, indices))

    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)
    gl.deleteVertexArray(vertexArray)
    gl.deleteBuffer(vertexBuffer)
    gl.deleteBuffer(indexBuffer)
  }
}

/** Creates a program; on failure, no shader is left behind. */
function createProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  attributeLocations?: Record<string, number>
): ShaderProgram {
  const vertexShader = new VertexShader(gl, vertexSource)
  let fragmentShader: FragmentShader | null = null
  try {
    fragmentShader = new FragmentShader(gl, fragmentSource)
    return new ShaderProgram(
      gl,
      vertexShader,
      fragmentShader,
      undefined,
      attributeLocations
    )
  } catch (error) {
    vertexShader.destruct()
    fragmentShader?.destruct()
    throw error
  }
}

/** Creates an empty RG32F texture with nearest filtering. */
function createLookupTexture(
  gl: WebGL2RenderingContext,
  size: number
): WebGLTexture {
  const texture = gl.createTexture()
  if (texture === null) throw new Error('Failed to create texture.')
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, size, size)
  gl.bindTexture(gl.TEXTURE_2D, null)
  return texture
}

/** Whether a cell is a corner of at least one quad. */
function isQuadCorner(grid: CurvilinearGrid, cell: number): boolean {
  const { nx, ny } = grid
  if (Number.isNaN(grid.lon[cell])) return false
  const column = cell % nx
  const row = (cell - column) / nx
  const hasEast = column < nx - 1
  const hasWest = column > 0
  return (
    (row < ny - 1 &&
      ((hasEast && grid.hasQuad(cell)) ||
        (hasWest && grid.hasQuad(cell - 1)))) ||
    (row > 0 &&
      ((hasEast && grid.hasQuad(cell - nx)) ||
        (hasWest && grid.hasQuad(cell - nx - 1))))
  )
}

/** An upper bound of the number of indices that {@link fillLines} writes. */
function maxLineIndices({ nx, ny, numQuads }: CurvilinearGrid): number {
  return 2 * Math.min(4 * numQuads, (nx - 1) * ny + nx * (ny - 1))
}

/** Writes each edge of the mesh once; returns the number of indices. */
function fillLines(grid: CurvilinearGrid, indices: Uint32Array): number {
  const { nx, ny } = grid
  let k = 0
  for (let row = 0; row < ny - 1; row++) {
    for (let column = 0; column < nx - 1; column++) {
      const a = row * nx + column
      if (!grid.hasQuad(a)) continue
      const d = a + nx + 1
      indices[k++] = a
      indices[k++] = a + 1
      indices[k++] = a
      indices[k++] = a + nx
      // The next quad along each axis, if there is one, draws the shared edge.
      if (column === nx - 2 || !grid.hasQuad(a + 1)) {
        indices[k++] = a + 1
        indices[k++] = d
      }
      if (row === ny - 2 || !grid.hasQuad(a + nx)) {
        indices[k++] = a + nx
        indices[k++] = d
      }
    }
  }
  return k
}

/** Writes two triangles per quad; returns the number of indices. */
function fillTriangles(grid: CurvilinearGrid, indices: Uint32Array): number {
  const { nx, ny } = grid
  let k = 0
  for (let row = 0; row < ny - 1; row++) {
    for (let column = 0; column < nx - 1; column++) {
      const a = row * nx + column
      if (!grid.hasQuad(a)) continue
      const c = a + nx
      indices[k++] = a
      indices[k++] = a + 1
      indices[k++] = c
      indices[k++] = a + 1
      indices[k++] = c + 1
      indices[k++] = c
    }
  }
  return k
}
