import { uploadTexture } from '../utils/textures'
import type { ShaderProgram } from '../utils/shader-program'
import type { VelocityImage } from '../utils/velocity-image'

/** Coordinate system of a regular grid. */
export type RegularGridCrs = 'EPSG:4326' | 'EPSG:3857'

/**
 * A regular grid, described by its cell centres.
 *
 * This follows Tempo's grid geometry: `(x0, y0)` is the centre of cell (0, 0),
 * and `dy` is negative when rows run from north to south.
 */
export interface RegularGrid {
  /** EPSG:4326: x and y in degrees. EPSG:3857: x and y in metres. */
  crs: RegularGridCrs
  /** Number of columns. */
  nx: number
  /** Number of rows. */
  ny: number
  /** x of the centre of cell (0, 0). */
  x0: number
  /** y of the centre of cell (0, 0). */
  y0: number
  /** Cell width; must be positive. */
  dx: number
  /** Cell height; negative when rows run from north to south. */
  dy: number
}

/** Value used for missing components in float textures; GPUs may flush NaN. */
export const MISSING_FLOAT_SENTINEL = -3e38

/** Default threshold below which float texture components are treated as missing. */
const DEFAULT_MISSING_FLOAT_THRESHOLD = -1e38

/**
 * Encoding for a floating-point external velocity texture (`RG32F` or `RG16F`)
 * storing physical `(u, v)` directly in the R and G channels.
 *
 * Components strictly below {@link missingThreshold} (default `-1e38`, matching
 * {@link MISSING_FLOAT_SENTINEL}), as well as `NaN` and `±Infinity`, are
 * treated as missing. Note that when rendering into an `RG16F` render target,
 * OpenGL ES 3.0 allows float16 overflow to clamp to `-65504.0` instead of
 * producing `-Infinity`; callers targeting `RG16F` FBOs should pass an explicit
 * {@link missingThreshold} (e.g. `-65000`) or write `NaN`/`-Infinity`.
 */
export interface FloatVelocityEncoding {
  type: 'float'
  /**
   * Components strictly less than this value are treated as missing.
   * Defaults to `-1e38`.
   */
  missingThreshold?: number
}

/**
 * Decoding parameters for an 8-bit `RG8`, `RGB8`, or `RGBA8` external velocity
 * texture.
 *
 * Each normalised texel component is decoded as `raw.r * uScale + uOffset` and
 * `raw.g * vScale + vOffset`. Pixels with `(raw.r == 1 && raw.g == 1)` or
 * `raw.a == 0` are treated as missing.
 */
export interface RG8VelocityEncoding {
  type: 'rg8'
  uScale: number
  uOffset: number
  vScale: number
  vOffset: number
}

/** How texels in a {@link VelocityTextureField} are decoded into `(u, v)`. */
export type VelocityTextureEncoding =
  | FloatVelocityEncoding
  | RG8VelocityEncoding

/**
 * A caller-owned `WebGLTexture` paired with its regular grid and decoding
 * metadata, for geographic mode without CPU upload or ownership transfer.
 *
 * The visualiser never deletes `texture` (neither on replacement nor in
 * `destruct()`), so callers can render into it in place across views and time
 * steps. After mutating `texture` contents in place, call
 * `GeographicStreamlineVisualiser.setVelocityField(field, false)` so cached
 * GPU state (such as the stationary magnitude background and spawn pyramid) is
 * invalidated.
 */
export interface VelocityTextureField {
  /** Regular grid geometry covered by `texture` (row 0 at `grid.y0`). */
  grid: RegularGrid
  /**
   * Caller-owned 2D texture (`RG32F`, `RG16F`, `RG8`, `RGB8`, or `RGBA8`).
   *
   * Must be texture-complete for `texelFetch` at level 0 (e.g. `NEAREST`
   * filtering for a single-level texture).
   */
  texture: WebGLTexture
  /**
   * How texels are decoded into physical `(u, v)`.
   * Defaults to `{ type: 'float' }` (direct float `(u, v)` with
   * {@link MISSING_FLOAT_SENTINEL} for missing cells).
   */
  encoding?: VelocityTextureEncoding
  /**
   * Upper bound on velocity magnitude (either `[maxU, maxV]` or a single max
   * speed), used to compute the substepping interval.
   *
   * When omitted: derived from offset and scale for `'rg8'` encoding, or falls
   * back to the colormap upper bound for `'float'` encoding.
   */
  maxVelocity?: [number, number] | number
}

/** Input velocity field accepted in geographic mode. */
export type GeographicVelocityField =
  | RegularVelocityChunk
  | VelocityTextureField

/** Validated, normalised metadata shared by CPU chunks and external textures. */
export interface VelocityFieldMetadata {
  readonly grid: Readonly<RegularGrid>
  readonly wraps: boolean
  readonly maxVelocity: [number, number] | null
  setUniforms(program: ShaderProgram, name: string): void
}

// EPSG:3857 uses the WGS 84 semi-major axis as its sphere radius.
const MERCATOR_RADIUS = 6378137
const MERCATOR_MAX_LATITUDE = 85.05112878
// Relative tolerance for deciding whether a grid covers the whole earth.
const WRAP_TOLERANCE = 1e-6

// Must match the constants in sample_velocity.glsl.
const GLSL_CRS = { 'EPSG:4326': 0, 'EPSG:3857': 1 } as const
const GLSL_ENCODING = { rg8: 0, float: 1 } as const

type Values =
  | { encoding: 'rg8'; image: VelocityImage }
  | { encoding: 'float32'; u: Float32Array; v: Float32Array }

/**
 * A velocity field on a regular grid in geographic mode.
 *
 * Components are true east (u) and north (v), in physical units. Values are
 * stored row-major with row 0 at `y0`, either as 8-bit RG with offset and
 * scale ({@link RegularVelocityChunk.fromImage}) or as float32
 * ({@link RegularVelocityChunk.fromComponents}).
 *
 * The same sampling is implemented on the CPU ({@link sample}) and on the GPU
 * (`sample_velocity.glsl`).
 */
export class RegularVelocityChunk {
  /** Whether the grid covers the whole earth in x, and so wraps around. */
  readonly wraps: boolean
  private cachedMaxVelocity: [number, number] | null = null

  private constructor(
    readonly grid: Readonly<RegularGrid>,
    private readonly values: Values
  ) {
    validateGrid(grid)
    this.wraps = gridWraps(grid)
  }

  /**
   * Creates a chunk from an 8-bit velocity image, e.g. a FEWS GeoTIFF.
   *
   * @param grid grid of the image; `nx` and `ny` must match its size.
   * @param image image whose rows follow the grid's rows: row 0 is at `y0`.
   */
  static fromImage(grid: RegularGrid, image: VelocityImage): RegularVelocityChunk {
    if (image.width !== grid.nx || image.height !== grid.ny) {
      throw new Error(
        `Image is ${image.width} × ${image.height}, but the grid is ${grid.nx} × ${grid.ny}.`
      )
    }
    return new RegularVelocityChunk({ ...grid }, { encoding: 'rg8', image })
  }

  /**
   * Creates a chunk from float components, without quantisation.
   *
   * @param grid grid of the components.
   * @param u row-major east components; NaN (or any non-finite value) is missing.
   * @param v row-major north components, same layout as `u`.
   */
  static fromComponents(
    grid: RegularGrid,
    u: ArrayLike<number>,
    v: ArrayLike<number>
  ): RegularVelocityChunk {
    validateGrid(grid)
    const numCells = grid.nx * grid.ny
    if (u.length !== numCells || v.length !== numCells) {
      throw new Error(
        `Expected ${numCells} values per component, got ${u.length} and ${v.length}.`
      )
    }
    return new RegularVelocityChunk(
      { ...grid },
      { encoding: 'float32', u: Float32Array.from(u), v: Float32Array.from(v) }
    )
  }

  /**
   * Returns the fractional (column, row) of a position. Cell centres are at
   * integer positions.
   *
   * @param lon longitude in degrees.
   * @param lat latitude in degrees.
   */
  gridPosition(lon: number, lat: number): [number, number] {
    const { crs, x0, y0, dx, dy } = this.grid
    let x: number
    let y: number
    if (crs === 'EPSG:3857') {
      const latClamped = Math.min(
        Math.max(lat, -MERCATOR_MAX_LATITUDE),
        MERCATOR_MAX_LATITUDE
      )
      x = (MERCATOR_RADIUS * lon * Math.PI) / 180
      y =
        MERCATOR_RADIUS *
        Math.log(Math.tan(Math.PI / 4 + (latClamped * Math.PI) / 360))
    } else {
      x = lon
      y = lat
    }
    const period = periodOf(crs)
    const west = x0 - 0.5 * dx
    const column = positiveModulo(x - west, period) / dx - 0.5
    const row = (y - y0) / dy
    return [column, row]
  }

  /**
   * Returns the velocity of one cell.
   *
   * @returns `[u, v]`, or null if the cell is missing or outside the grid.
   */
  cellVelocity(column: number, row: number): [number, number] | null {
    const { nx, ny } = this.grid
    if (this.wraps) column = positiveModulo(column, nx)
    if (column < 0 || column >= nx || row < 0 || row >= ny) return null
    if (this.values.encoding === 'rg8') {
      return this.values.image.velocityAt(column, row)
    }
    const index = row * nx + column
    const u = this.values.u[index] as number
    const v = this.values.v[index] as number
    return Number.isFinite(u) && Number.isFinite(v) ? [u, v] : null
  }

  /**
   * Samples the velocity at a position.
   *
   * A position is missing if its nearest cell is missing or outside the grid.
   * Otherwise the velocity is interpolated bilinearly over the four
   * surrounding cells, leaving out missing ones and renormalising the weights.
   *
   * @param lon longitude in degrees.
   * @param lat latitude in degrees.
   * @returns `[u, v]`, or null if the position is missing.
   */
  sample(lon: number, lat: number): [number, number] | null {
    const [column, row] = this.gridPosition(lon, lat)
    if (
      this.cellVelocity(Math.floor(column + 0.5), Math.floor(row + 0.5)) ===
      null
    ) {
      return null
    }

    const baseColumn = Math.floor(column)
    const baseRow = Math.floor(row)
    const fx = column - baseColumn
    const fy = row - baseRow

    let u = 0
    let v = 0
    let weightSum = 0
    for (const [dc, dr, weight] of [
      [0, 0, (1 - fx) * (1 - fy)],
      [1, 0, fx * (1 - fy)],
      [0, 1, (1 - fx) * fy],
      [1, 1, fx * fy]
    ] as const) {
      const velocity = this.cellVelocity(baseColumn + dc, baseRow + dr)
      if (velocity === null) continue
      u += weight * velocity[0]
      v += weight * velocity[1]
      weightSum += weight
    }
    return [u / weightSum, v / weightSum]
  }

  /** Largest absolute u and v of all valid cells. */
  maxVelocity(): [number, number] {
    if (this.cachedMaxVelocity) return this.cachedMaxVelocity
    if (this.values.encoding === 'rg8') {
      const { uOffset, uScale, vOffset, vScale } = this.values.image
      this.cachedMaxVelocity = [
        Math.max(Math.abs(uOffset), Math.abs(uOffset + uScale)),
        Math.max(Math.abs(vOffset), Math.abs(vOffset + vScale))
      ]
      return this.cachedMaxVelocity
    }
    let uMax = 0
    let vMax = 0
    const { u, v } = this.values
    for (let i = 0; i < u.length; i++) {
      const ui = u[i] as number
      const vi = v[i] as number
      if (!Number.isFinite(ui) || !Number.isFinite(vi)) continue
      uMax = Math.max(uMax, Math.abs(ui))
      vMax = Math.max(vMax, Math.abs(vi))
    }
    this.cachedMaxVelocity = [uMax, vMax]
    return this.cachedMaxVelocity
  }

  /**
   * Uploads the values to a new texture for `sample_velocity.glsl`.
   *
   * RG8 values become an RGB(A)8 texture; float values an RG32F texture with
   * {@link MISSING_FLOAT_SENTINEL} for missing cells. Both use nearest
   * filtering, since the shader interpolates itself. The caller owns the
   * texture. Compatible storage is reused, and the caller retains ownership
   * of any replaced texture.
   */
  createTexture(
    gl: WebGL2RenderingContext,
    previous?: WebGLTexture | null
  ): WebGLTexture {
    if (this.values.encoding === 'rg8') {
      return this.values.image.toTexture(gl, false, previous)
    }

    const { nx, ny } = this.grid
    const { u, v } = this.values
    const data = new Float32Array(2 * nx * ny)
    for (let i = 0; i < nx * ny; i++) {
      const ui = u[i] as number
      const vi = v[i] as number
      const isValid = Number.isFinite(ui) && Number.isFinite(vi)
      data[2 * i] = isValid ? ui : MISSING_FLOAT_SENTINEL
      data[2 * i + 1] = isValid ? vi : MISSING_FLOAT_SENTINEL
    }

    return uploadTexture(gl, gl.NEAREST, data, nx, ny, previous)
  }

  /**
   * Sets a `VelocityGrid` uniform struct (see `sample_velocity.glsl`).
   *
   * @param program linked and currently used program.
   * @param name name of the uniform, e.g. `u_velocity_grid`.
   */
  setUniforms(program: ShaderProgram, name: string): void {
    const encoding: VelocityTextureEncoding =
      this.values.encoding === 'rg8'
        ? {
            type: 'rg8',
            uScale: this.values.image.uScale,
            uOffset: this.values.image.uOffset,
            vScale: this.values.image.vScale,
            vOffset: this.values.image.vOffset
          }
        : { type: 'float' }
    setVelocityGridUniforms(program, name, this.grid, this.wraps, encoding)
  }
}

/** Returns whether a regular grid covers the whole earth in x and wraps. */
export function gridWraps(grid: Readonly<RegularGrid>): boolean {
  const period = periodOf(grid.crs)
  return grid.nx * grid.dx >= period * (1 - WRAP_TOLERANCE)
}

/** Sets a `VelocityGrid` uniform struct (see `sample_velocity.glsl`). */
export function setVelocityGridUniforms(
  program: ShaderProgram,
  name: string,
  grid: Readonly<RegularGrid>,
  wraps: boolean,
  encoding: VelocityTextureEncoding
): void {
  const gl = program.gl
  // WebGL ignores a null location: shaders for multi-grid fields do not use
  // every member.
  const location = (member: string) =>
    program.findUniformLocation(`${name}.${member}`)
  const { crs, nx, ny, x0, y0, dx, dy } = grid

  gl.uniform1i(location('crs'), GLSL_CRS[crs])
  gl.uniform2f(location('origin'), x0, y0)
  gl.uniform2f(location('spacing'), dx, dy)
  gl.uniform2i(location('size'), nx, ny)
  gl.uniform1i(location('wraps'), wraps ? 1 : 0)
  gl.uniform1i(location('encoding'), GLSL_ENCODING[encoding.type])
  if (encoding.type === 'rg8') {
    const { uScale, uOffset, vScale, vOffset } = encoding
    gl.uniform4f(location('decode'), uScale, uOffset, vScale, vOffset)
  } else {
    const threshold =
      encoding.missingThreshold ?? DEFAULT_MISSING_FLOAT_THRESHOLD
    gl.uniform4f(location('decode'), threshold, 0, 0, 0)
  }
}

function normaliseVelocityTextureEncoding(
  rawEncoding: VelocityTextureEncoding | undefined
): VelocityTextureEncoding {
  const encoding = rawEncoding ?? { type: 'float' as const }
  if (encoding.type === 'rg8') {
    const { uScale, uOffset, vScale, vOffset } = encoding
    if (![uScale, uOffset, vScale, vOffset].every(Number.isFinite)) {
      throw new Error('RG8 velocity encoding scale and offset must be finite.')
    }
    return { type: 'rg8', uScale, uOffset, vScale, vOffset }
  }
  if (encoding.type === 'float') {
    const { missingThreshold } = encoding
    if (missingThreshold !== undefined && !Number.isFinite(missingThreshold)) {
      throw new Error('Float velocity missingThreshold must be finite.')
    }
    return missingThreshold === undefined
      ? { type: 'float' }
      : { type: 'float', missingThreshold }
  }
  throw new Error(
    `Unsupported velocity texture encoding "${String((encoding as { type?: unknown }).type)}".`
  )
}

function resolveExternalMaxVelocity(
  maxVelocity: number | [number, number] | undefined,
  encoding: VelocityTextureEncoding
): [number, number] | null {
  if (maxVelocity === undefined) {
    if (encoding.type !== 'rg8') return null
    const { uOffset, uScale, vOffset, vScale } = encoding
    return [
      Math.max(Math.abs(uOffset), Math.abs(uOffset + uScale)),
      Math.max(Math.abs(vOffset), Math.abs(vOffset + vScale))
    ]
  }
  if (typeof maxVelocity === 'number') {
    if (!Number.isFinite(maxVelocity) || maxVelocity < 0) {
      throw new Error('maxVelocity must be a finite non-negative number.')
    }
    return [maxVelocity, 0]
  }
  const [maxU, maxV] = maxVelocity
  if (!Number.isFinite(maxU) || !Number.isFinite(maxV) || maxU < 0 || maxV < 0) {
    throw new Error('maxVelocity components must be finite and non-negative.')
  }
  return [maxU, maxV]
}

/** Validates and normalises a {@link GeographicVelocityField}. */
export function resolveVelocityFieldMetadata(
  field: GeographicVelocityField
): VelocityFieldMetadata {
  if (field instanceof RegularVelocityChunk) {
    return {
      grid: field.grid,
      wraps: field.wraps,
      maxVelocity: field.maxVelocity(),
      setUniforms: (program, name) => field.setUniforms(program, name)
    }
  }

  if (!field.texture) {
    throw new Error('VelocityTextureField requires a WebGLTexture.')
  }
  validateGrid(field.grid)
  const grid: RegularGrid = { ...field.grid }
  const wraps = gridWraps(grid)
  const encoding = normaliseVelocityTextureEncoding(field.encoding)
  const maxVelocity = resolveExternalMaxVelocity(field.maxVelocity, encoding)

  return {
    grid,
    wraps,
    maxVelocity,
    setUniforms: (program, name) =>
      setVelocityGridUniforms(program, name, grid, wraps, encoding)
  }
}

function periodOf(crs: RegularGridCrs): number {
  return crs === 'EPSG:3857' ? 2 * Math.PI * MERCATOR_RADIUS : 360
}

function positiveModulo(value: number, period: number): number {
  return value - period * Math.floor(value / period)
}

interface PreviousRegularPair {
  field: unknown
  fieldTo: unknown
  texture: WebGLTexture | null
  textureTo: WebGLTexture | null
  owns: boolean
  ownsTo: boolean
}

function findReusableRegularTexture(
  target: GeographicVelocityField,
  prev: PreviousRegularPair
): WebGLTexture | null {
  if (!(target instanceof RegularVelocityChunk)) return null
  if (target === prev.field && prev.texture) return prev.texture
  if (target === prev.fieldTo && prev.textureTo) return prev.textureTo
  return null
}

function collectSpareRegularTextures(
  prev: PreviousRegularPair,
  kept: ReadonlySet<WebGLTexture>
): WebGLTexture[] {
  const spare: WebGLTexture[] = []
  if (prev.owns && prev.texture && !kept.has(prev.texture)) {
    spare.push(prev.texture)
  }
  if (
    prev.ownsTo &&
    prev.textureTo &&
    prev.textureTo !== prev.texture &&
    !kept.has(prev.textureTo)
  ) {
    spare.push(prev.textureTo)
  }
  return spare
}

function acquireRegularTexture(
  gl: WebGL2RenderingContext,
  target: GeographicVelocityField,
  reusable: WebGLTexture | null,
  spare: WebGLTexture[],
  newlyAllocated: WebGLTexture[]
): { texture: WebGLTexture; owns: boolean } {
  if (reusable) return { texture: reusable, owns: true }
  if (target instanceof RegularVelocityChunk) {
    const old = spare.pop() ?? null
    const texture = target.createTexture(gl, old)
    if (old && old !== texture) spare.push(old)
    if (texture !== old) newlyAllocated.push(texture)
    return { texture, owns: true }
  }
  return { texture: target.texture, owns: false }
}

/**
 * Resolves and reuses GPU textures for a pair of regular geographic velocity
 * fields, deleting any previously owned textures that are no longer needed.
 */
export function resolveRegularPairTextures(
  gl: WebGL2RenderingContext,
  from: GeographicVelocityField,
  to: GeographicVelocityField,
  prev: PreviousRegularPair
): {
  texFrom: WebGLTexture
  texTo: WebGLTexture
  ownsFrom: boolean
  ownsTo: boolean
} {
  const reusableFrom = findReusableRegularTexture(from, prev)
  const reusableTo = findReusableRegularTexture(to, prev)
  const kept = new Set<WebGLTexture>()
  if (reusableFrom) kept.add(reusableFrom)
  if (reusableTo) kept.add(reusableTo)

  const spare = collectSpareRegularTextures(prev, kept)
  const newlyAllocated: WebGLTexture[] = []

  let texFrom: WebGLTexture
  let ownsFrom: boolean
  let texTo: WebGLTexture
  let ownsTo: boolean
  try {
    const first = acquireRegularTexture(
      gl,
      from,
      reusableFrom,
      spare,
      newlyAllocated
    )
    texFrom = first.texture
    ownsFrom = first.owns
    if (to === from) {
      texTo = texFrom
      ownsTo = false
    } else {
      const second = acquireRegularTexture(
        gl,
        to,
        reusableTo,
        spare,
        newlyAllocated
      )
      texTo = second.texture
      ownsTo = second.owns
    }
  } catch (error) {
    for (const tex of newlyAllocated) gl.deleteTexture(tex)
    throw error
  }

  for (const unused of spare) {
    if (unused !== texFrom && unused !== texTo) gl.deleteTexture(unused)
  }
  return { texFrom, texTo, ownsFrom, ownsTo }
}

export function validateGrid(grid: RegularGrid): void {
  const { crs, nx, ny, x0, y0, dx, dy } = grid
  if (crs !== 'EPSG:4326' && crs !== 'EPSG:3857') {
    throw new Error(`Unsupported grid coordinate system "${String(crs)}".`)
  }
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx <= 0 || ny <= 0) {
    throw new Error('Grid size must be positive integers.')
  }
  if (![x0, y0, dx, dy].every(Number.isFinite)) {
    throw new Error('Grid origin and spacing must be finite.')
  }
  if (dx <= 0) throw new Error('Grid dx must be positive.')
  if (dy === 0) throw new Error('Grid dy must not be zero.')
}
