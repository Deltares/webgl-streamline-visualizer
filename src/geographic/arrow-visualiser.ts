import arrowVertexBody from '../shaders/geo_arrow.vert.glsl'
import arrowFragmentSource from '../shaders/geo_arrow.frag.glsl'

import type { Colormap } from '../utils/colormap'
import { parseCssRgbaColor } from '../utils/particle-texture'
import { FragmentShader, VertexShader } from '../utils/shader'
import {
  ShaderProgram,
  bindTexture,
  createAndFillStaticBuffer
} from '../utils/shader-program'
import { createTexture } from '../utils/textures'
import { clampVelocityBlend } from '../utils/field-program'
import { sameRegularGridGeometry, withBlendedArrow } from './blended-shaders'
import { mercatorBoundsOf, unionOfBounds, type MercatorBounds } from './domain-mesh'
import {
  ATTRIBUTE_LOCATIONS,
  ProjectionProgramCache,
  type ProjectionShaderData,
  type ProjectionUniformData,
  assembleVertexShader,
  setProjectionUniforms
} from './programs'
import {
  RegularVelocityChunk,
  resolveRegularPairTextures,
  resolveVelocityFieldMetadata,
  type GeographicVelocityField,
  type VelocityFieldMetadata
} from './regular-velocity-chunk'

/** Behaviour for arrows whose speed is strictly below `minSpeed`. */
export type ArrowCalmStyle = 'hide' | 'dot'

/** Styling and scaling options for {@link GeographicArrowVisualiser}. */
export interface GeographicArrowOptions {
  /** Target spacing between arrows at integer zoom, in CSS pixels. Default: 36. */
  spacingPx?: number
  /** Arrow length at `minSpeed`, in CSS pixels. Default: 10. */
  minLengthPx?: number
  /**
   * Arrow length at `maxSpeed`, in CSS pixels. Set equal to `minLengthPx` for
   * fixed-length arrows. Default: 28.
   */
  maxLengthPx?: number
  /** Shaft stroke width, in CSS pixels. Default: 2. */
  strokeWidthPx?: number
  /** Arrowhead length as a fraction of the arrow length. Default: 0.35. */
  headScale?: number
  /** Speeds strictly below this value are treated as calm. Default: 0.05. */
  minSpeed?: number
  /**
   * Speed mapped to `maxLengthPx`. When omitted, defaults to `colormap.end`
   * (or `1` if no colormap is set).
   */
  maxSpeed?: number
  /**
   * Exponent applied to the normalised speed before mapping to arrow length.
   * Values below 1 (e.g. `0.65`) keep weaker flows legible beside fast jets.
   * Default: 1.
   */
  speedExponent?: number
  /** Whether calm locations are hidden or rendered as a dot. Default: `'hide'`. */
  calmStyle?: ArrowCalmStyle
  /**
   * Optional uniform CSS colour (e.g. `'#ffffff'`, `'#0f172a'`). When omitted,
   * arrows are coloured using `colormap`.
   */
  color?: string
  /** Overall arrow opacity in `[0, 1]`. Default: 1. */
  opacity?: number
  /**
   * Contrasting SDF halo CSS colour (unused when `haloWidthPx` is `0`).
   * Default: `'rgba(0, 0, 0, 0.45)'`.
   */
  haloColor?: string
  /** SDF halo width in CSS pixels; `0` disables the halo. Default: 0. */
  haloWidthPx?: number
}

/** Per-frame view input for {@link GeographicArrowVisualiser}. */
export interface GeographicArrowView {
  shaderData: ProjectionShaderData
  projectionData: ProjectionUniformData
  /** Map zoom level (`512 * 2^zoom` CSS pixels per world). */
  zoom: number
  /** Drawing-buffer pixels per CSS pixel. */
  pixelRatio: number
  /** Metres per drawing-buffer pixel at the view centre (for heading projection). */
  metresPerPixel: number
  /** Range of world copies to draw, as offsets in Web Mercator x. */
  worldCopies: [min: number, max: number]
  /**
   * Optional visible bounds in Web Mercator `0..1` (`x` may extend outside
   * `0..1` across world copies or the antimeridian). When omitted, the field's
   * full domain is used.
   */
  visibleBounds?: MercatorBounds | null
}

/** A single instanced draw pass over a rectangular subset of the dyadic lattice. */
export interface ArrowDrawPass {
  ixMin: number
  ixMax: number
  iyMin: number
  iyMax: number
  worldOffset: number
}

const DEFAULT_SPACING_PX = 36
const DEFAULT_MIN_LENGTH_PX = 10
const DEFAULT_MAX_LENGTH_PX = 28
const DEFAULT_STROKE_WIDTH_PX = 2
const DEFAULT_HEAD_SCALE = 0.35
const DEFAULT_MIN_SPEED = 0.05
const DEFAULT_SPEED_EXPONENT = 1
const DEFAULT_OPACITY = 1
const DEFAULT_HALO_COLOR = 'rgba(0, 0, 0, 0.45)'
const DEFAULT_HALO_WIDTH_PX = 0
const NUM_SEGMENTS_COLORMAP = 64
const MIN_LEVEL_FINE = 1
// 2^24 stays exact in both 32-bit int and IEEE-754 float32 in GLSL.
const MAX_LEVEL_FINE = 24
const MAPLIBRE_TILE_SIZE = 512

const QUAD_CORNERS = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1])

interface ResolvedArrowOptions {
  spacingPx: number
  minLengthPx: number
  maxLengthPx: number
  strokeWidthPx: number
  headScale: number
  minSpeed: number
  maxSpeed: number | undefined
  speedExponent: number
  calmStyle: ArrowCalmStyle
  color: string | undefined
  opacity: number
  haloColor: string
  haloWidthPx: number
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number.`)
  }
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number.`)
  }
}

/** Fills in the defaults; throws if an option is invalid. */
export function resolveArrowOptions(
  options: GeographicArrowOptions
): ResolvedArrowOptions {
  const spacingPx = options.spacingPx ?? DEFAULT_SPACING_PX
  const minLengthPx = options.minLengthPx ?? DEFAULT_MIN_LENGTH_PX
  const maxLengthPx = options.maxLengthPx ?? DEFAULT_MAX_LENGTH_PX
  const strokeWidthPx = options.strokeWidthPx ?? DEFAULT_STROKE_WIDTH_PX
  const headScale = options.headScale ?? DEFAULT_HEAD_SCALE
  const minSpeed = options.minSpeed ?? DEFAULT_MIN_SPEED
  const maxSpeed = options.maxSpeed
  const speedExponent = options.speedExponent ?? DEFAULT_SPEED_EXPONENT
  const calmStyle = options.calmStyle ?? 'hide'
  const opacity = options.opacity ?? DEFAULT_OPACITY
  const haloColor = options.haloColor ?? DEFAULT_HALO_COLOR
  const haloWidthPx = options.haloWidthPx ?? DEFAULT_HALO_WIDTH_PX

  assertPositiveFinite('spacingPx', spacingPx)
  assertNonNegativeFinite('minLengthPx', minLengthPx)
  assertNonNegativeFinite('maxLengthPx', maxLengthPx)
  assertPositiveFinite('strokeWidthPx', strokeWidthPx)
  assertNonNegativeFinite('headScale', headScale)
  assertNonNegativeFinite('minSpeed', minSpeed)
  if (maxSpeed !== undefined) assertNonNegativeFinite('maxSpeed', maxSpeed)
  assertPositiveFinite('speedExponent', speedExponent)
  if (!Number.isFinite(opacity)) {
    throw new TypeError('opacity must be a finite number.')
  }
  assertNonNegativeFinite('haloWidthPx', haloWidthPx)

  return {
    spacingPx,
    minLengthPx,
    maxLengthPx,
    strokeWidthPx,
    headScale: Math.min(headScale, 1),
    minSpeed,
    maxSpeed,
    speedExponent,
    calmStyle,
    color: options.color,
    opacity: Math.min(Math.max(opacity, 0), 1),
    haloColor,
    haloWidthPx
  }
}

function wrapUnitIntervals(west: number, east: number): [number, number][] {
  const span = east - west
  if (span >= 1 - 1e-9) return [[0, 1]]
  if (span < 0) return []
  const w = west - Math.floor(west)
  const e = w + span
  if (e <= 1) return [[w, e]]
  return [
    [w, 1],
    [0, e - 1]
  ]
}

/**
 * Computes the continuous dyadic zoom level, integer base level, and fine
 * lattice level for a given map zoom and target CSS-pixel spacing.
 */
export function computeDyadicLevel(
  zoom: number,
  spacingPx: number
): { zCont: number; levelBase: number; levelFine: number; cellSize: number } {
  const zCont = zoom + Math.log2(MAPLIBRE_TILE_SIZE / spacingPx)
  const rawFine = Math.floor(zCont) + 1
  const levelFine = Math.min(Math.max(rawFine, MIN_LEVEL_FINE), MAX_LEVEL_FINE)
  const levelBase = levelFine - 1
  const cellSize = 2 ** -levelFine
  return { zCont, levelBase, levelFine, cellSize }
}

interface LatticeSlice {
  iyMin: number
  iyMax: number
  n: number
  delta: number
}

function computeGlobeIntervalPass(
  fieldRange: [number, number],
  viewRange: [number, number],
  slice: LatticeSlice
): ArrowDrawPass | null {
  const w = Math.max(fieldRange[0], viewRange[0])
  const e = Math.min(fieldRange[1], viewRange[1])
  if (w > e) return null
  const ixMin = Math.max(0, Math.ceil(w / slice.delta))
  const ixMax = Math.min(slice.n - 1, Math.floor(e / slice.delta))
  return ixMin <= ixMax
    ? { ixMin, ixMax, iyMin: slice.iyMin, iyMax: slice.iyMax, worldOffset: 0 }
    : null
}

function computeGlobeDrawPasses(
  fieldBounds: MercatorBounds,
  fieldWraps: boolean,
  visibleBounds: MercatorBounds | null,
  slice: LatticeSlice
): ArrowDrawPass[] {
  const fieldIntervals: [number, number][] = fieldWraps
    ? [[0, 1]]
    : wrapUnitIntervals(fieldBounds.west, fieldBounds.east)
  const viewIntervals: [number, number][] = visibleBounds
    ? wrapUnitIntervals(visibleBounds.west, visibleBounds.east)
    : [[0, 1]]

  const passes: ArrowDrawPass[] = []
  for (const fieldRange of fieldIntervals) {
    for (const viewRange of viewIntervals) {
      const pass = computeGlobeIntervalPass(fieldRange, viewRange, slice)
      if (pass) passes.push(pass)
    }
  }
  return passes
}

function computeMercatorCopyPass(
  fieldBounds: MercatorBounds,
  fieldWraps: boolean,
  visibleBounds: MercatorBounds | null,
  copy: number,
  slice: LatticeSlice
): ArrowDrawPass | null {
  const fw = fieldWraps ? copy : fieldBounds.west + copy
  const fe = fieldWraps ? copy + 1 : fieldBounds.east + copy
  const w = visibleBounds ? Math.max(fw, visibleBounds.west) : fw
  const e = visibleBounds ? Math.min(fe, visibleBounds.east) : fe
  if (w > e) return null

  const rawMin = Math.ceil((w - copy) / slice.delta)
  const rawMax = Math.floor((e - copy) / slice.delta)
  const ixMin = fieldWraps ? Math.max(0, rawMin) : rawMin
  const ixMax = fieldWraps ? Math.min(slice.n - 1, rawMax) : rawMax
  return ixMin <= ixMax
    ? {
        ixMin,
        ixMax,
        iyMin: slice.iyMin,
        iyMax: slice.iyMax,
        worldOffset: copy
      }
    : null
}

function computeMercatorDrawPasses(
  fieldBounds: MercatorBounds,
  fieldWraps: boolean,
  visibleBounds: MercatorBounds | null,
  worldCopies: [number, number],
  slice: LatticeSlice
): ArrowDrawPass[] {
  const passes: ArrowDrawPass[] = []
  for (let copy = worldCopies[0]; copy <= worldCopies[1]; copy++) {
    const pass = computeMercatorCopyPass(
      fieldBounds,
      fieldWraps,
      visibleBounds,
      copy,
      slice
    )
    if (pass) passes.push(pass)
  }
  return passes
}

/**
 * Computes the lattice index rectangles to draw for the current field and view.
 */
export function computeArrowDrawPasses(
  fieldBounds: MercatorBounds,
  fieldWraps: boolean,
  visibleBounds: MercatorBounds | null,
  worldCopies: [number, number],
  levelFine: number,
  isGlobe: boolean
): ArrowDrawPass[] {
  const n = 2 ** levelFine
  const delta = 1 / n

  const north = visibleBounds
    ? Math.max(fieldBounds.north, visibleBounds.north)
    : fieldBounds.north
  const south = visibleBounds
    ? Math.min(fieldBounds.south, visibleBounds.south)
    : fieldBounds.south
  const iyMin = Math.max(1, Math.ceil(north / delta))
  const iyMax = Math.min(n - 1, Math.floor(south / delta))
  if (iyMin > iyMax) return []

  const slice: LatticeSlice = { iyMin, iyMax, n, delta }
  if (isGlobe) {
    return computeGlobeDrawPasses(fieldBounds, fieldWraps, visibleBounds, slice)
  }

  return computeMercatorDrawPasses(
    fieldBounds,
    fieldWraps,
    visibleBounds,
    worldCopies,
    slice
  )
}

async function createArrowProgram(
  gl: WebGL2RenderingContext,
  shaderData: ProjectionShaderData,
  isBlended = false
): Promise<ShaderProgram> {
  const vertexShader = new VertexShader(
    gl,
    assembleVertexShader(shaderData, withBlendedArrow(arrowVertexBody, isBlended))
  )
  const fragmentShader = new FragmentShader(gl, arrowFragmentSource)
  const program = new ShaderProgram(
    gl,
    vertexShader,
    fragmentShader,
    undefined,
    ATTRIBUTE_LOCATIONS.arrow
  )
  try {
    await program.link()
  } catch (error) {
    program.destruct()
    throw error
  }
  return program
}

class ArrowProgramCache extends ProjectionProgramCache<ShaderProgram> {
  isBlended = false

  constructor(gl: WebGL2RenderingContext, onReady?: () => void) {
    super(
      gl,
      (ctx, shaderData) => createArrowProgram(ctx, shaderData, this.isBlended),
      onReady
    )
  }

  protected override keyOf(variantName: string): string {
    return this.isBlended ? `${variantName}|blended` : variantName
  }
}

/**
 * Renders static stream vector arrows on a world-anchored dyadic lattice in
 * geographic mode, projected by MapLibre.
 *
 * Unlike {@link GeographicStreamlineVisualiser}, this visualiser is stateless
 * (no particle buffers, transform feedback, or trail textures) and only needs
 * to render when the camera, field, colormap, or options change.
 */
export class GeographicArrowVisualiser {
  private readonly gl: WebGL2RenderingContext
  private width: number
  private height: number
  private _options: ResolvedArrowOptions
  private readonly programs: ArrowProgramCache

  private quadBuffer: WebGLBuffer | null = null
  private quadVertexArray: WebGLVertexArrayObject | null = null

  private colormap: Colormap | null = null
  private colormapTexture: WebGLTexture | null = null
  private fallbackColormapTexture: WebGLTexture | null = null
  private uniformColor: [number, number, number, number] = [1, 1, 1, 1]
  private haloColor: [number, number, number, number] = [0, 0, 0, 0.45]

  private field: GeographicVelocityField | null = null
  private fieldTo: GeographicVelocityField | null = null
  private _velocityBlend = 0
  private fieldMeta: VelocityFieldMetadata | null = null
  private fieldMetaTo: VelocityFieldMetadata | null = null
  private fieldBounds: MercatorBounds | null = null
  private velocityTexture: WebGLTexture | null = null
  private velocityTextureTo: WebGLTexture | null = null
  private ownsVelocityTexture = false
  private ownsVelocityTextureTo = false

  private view: GeographicArrowView | null = null
  private _isInitialised = false

  constructor(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    options: GeographicArrowOptions = {},
    onProgramsReady?: () => void
  ) {
    this.gl = gl
    this.width = width
    this.height = height
    this._options = resolveArrowOptions(options)
    this.programs = new ArrowProgramCache(gl, onProgramsReady)
    this.syncParsedColors()
  }

  get isInitialised(): boolean {
    return this._isInitialised
  }

  get options(): GeographicArrowOptions {
    return { ...this._options }
  }

  get velocityField(): GeographicVelocityField | null {
    return this.field
  }

  /** Current time-interpolation blend factor in `[0, 1]`. */
  get velocityBlend(): number {
    return this._velocityBlend
  }

  /** Allocates the static quad geometry and optional colormap texture. */
  initialise(colormap?: Colormap): void {
    const gl = this.gl

    this.quadVertexArray = gl.createVertexArray()
    if (!this.quadVertexArray) {
      throw new Error('Failed to create arrow vertex array.')
    }
    gl.bindVertexArray(this.quadVertexArray)
    this.quadBuffer = createAndFillStaticBuffer(gl, QUAD_CORNERS)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer)
    gl.vertexAttribPointer(
      ATTRIBUTE_LOCATIONS.arrow.a_corner,
      2,
      gl.FLOAT,
      false,
      0,
      0
    )
    gl.enableVertexAttribArray(ATTRIBUTE_LOCATIONS.arrow.a_corner)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)

    // Keep a complete 1×1 white texture bound when no colormap is set so the
    // sampler uniform is always valid in WebGL2.
    this.fallbackColormapTexture = createTexture(
      gl,
      gl.LINEAR,
      new Uint8Array([255, 255, 255]),
      1,
      1
    )

    if (colormap) this.setColorMap(colormap)
    this._isInitialised = true
  }

  /** Pre-compiles the arrow shader program for a projection variant. */
  async prepareProjection(shaderData: ProjectionShaderData): Promise<void> {
    await this.programs.prepare(shaderData)
  }

  setDimensions(width: number, height: number): void {
    this.width = width
    this.height = height
  }

  setColorMap(colormap: Colormap): void {
    this.colormap = colormap
    if (this.colormapTexture) this.gl.deleteTexture(this.colormapTexture)
    this.colormapTexture = colormap.toTexture(this.gl, NUM_SEGMENTS_COLORMAP)
  }

  setOptions(options: Partial<GeographicArrowOptions>): void {
    this._options = resolveArrowOptions({ ...this._options, ...options })
    this.syncParsedColors()
  }

  /**
   * Sets the velocity field.
   *
   * Accepts a CPU {@link RegularVelocityChunk} (uploaded once and owned by the
   * visualiser) or a caller-owned {@link VelocityTextureField} (bound directly
   * without taking ownership).
   */
  setVelocityField(field: GeographicVelocityField): void {
    const meta = resolveVelocityFieldMetadata(field)
    const prevFrom = this.ownsVelocityTexture ? this.velocityTexture : null
    const prevTo =
      this.ownsVelocityTextureTo &&
      this.velocityTextureTo !== this.velocityTexture
        ? this.velocityTextureTo
        : null
    const texture = field instanceof RegularVelocityChunk
      ? field.createTexture(this.gl, prevFrom)
      : field.texture
    if (prevFrom && prevFrom !== texture) this.gl.deleteTexture(prevFrom)
    if (prevTo && prevTo !== texture) this.gl.deleteTexture(prevTo)
    this.programs.isBlended = false
    this.velocityTexture = texture
    this.velocityTextureTo = null
    this.ownsVelocityTexture = field instanceof RegularVelocityChunk
    this.ownsVelocityTextureTo = false
    this.field = field
    this.fieldTo = null
    this._velocityBlend = 0
    this.fieldMeta = meta
    this.fieldMetaTo = null
    this.fieldBounds = mercatorBoundsOf(meta)
  }

  /**
   * Sets two velocity fields and a blend factor in `[0, 1]` for GPU time
   * interpolation. Use {@link setVelocityBlend} to scrub without re-uploading.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityFields(
    from: GeographicVelocityField,
    to: GeographicVelocityField,
    blend: number
  ): void {
    const clamped = clampVelocityBlend(blend)
    const metaFrom = resolveVelocityFieldMetadata(from)
    const metaTo = resolveVelocityFieldMetadata(to)

    const { texFrom, texTo, ownsFrom, ownsTo } = resolveRegularPairTextures(
      this.gl,
      from,
      to,
      {
        field: this.field,
        fieldTo: this.fieldTo,
        texture: this.velocityTexture,
        textureTo: this.velocityTextureTo,
        owns: this.ownsVelocityTexture,
        ownsTo: this.ownsVelocityTextureTo
      }
    )

    this.programs.isBlended = true
    this.velocityTexture = texFrom
    this.velocityTextureTo = texTo
    this.ownsVelocityTexture = ownsFrom
    this.ownsVelocityTextureTo = ownsTo
    this.field = from
    this.fieldTo = to
    this._velocityBlend = clamped
    this.fieldMeta = metaFrom
    this.fieldMetaTo = metaTo
    this.fieldBounds = unionOfBounds(
      mercatorBoundsOf(metaFrom),
      mercatorBoundsOf(metaTo)
    )
  }

  /**
   * Updates only the GPU time-interpolation blend factor (`[0, 1]`).
   * Has no effect when only a single velocity field is active.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityBlend(blend: number): void {
    const clamped = clampVelocityBlend(blend)
    if (!this.fieldTo || clamped === this._velocityBlend) return
    this._velocityBlend = clamped
  }

  setView(view: GeographicArrowView): void {
    this.view = view
  }

  /** Draws the static arrow lattice for the current view and velocity field. */
  renderFrame(): void {
    const view = this.view
    if (
      !this._isInitialised ||
      !view ||
      !this.fieldMeta ||
      !this.fieldBounds ||
      !this.velocityTexture ||
      !this.quadVertexArray
    ) {
      return
    }

    const program = this.programs.get(view.shaderData)
    if (!program) return

    const gl = this.gl
    const opts = this._options
    const pixelRatio = view.pixelRatio > 0 ? view.pixelRatio : 1
    const isGlobe = view.shaderData.variantName !== 'mercator'
    const globeWeight = isGlobe
      ? Math.min(Math.max(view.projectionData.projectionTransition, 0), 1)
      : 0

    const { zCont, levelBase, levelFine, cellSize } = computeDyadicLevel(
      view.zoom,
      opts.spacingPx
    )

    const passes = computeArrowDrawPasses(
      this.fieldBounds,
      this.fieldMeta.wraps || Boolean(this.fieldMetaTo?.wraps),
      view.visibleBounds ?? null,
      view.worldCopies,
      levelFine,
      isGlobe
    )
    if (passes.length === 0) return

    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.depthMask(false)
    gl.colorMask(true, true, true, true)
    gl.viewport(0, 0, this.width, this.height)

    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA
    )

    program.use()
    gl.bindVertexArray(this.quadVertexArray)

    this.bindArrowUniforms(
      program,
      view,
      pixelRatio,
      { zCont, levelBase, cellSize },
      globeWeight
    )

    const gridOriginLoc = program.getUniformLocation('u_grid_origin')
    const gridColsLoc = program.getUniformLocation('u_grid_cols')
    const worldOffsetLoc = program.getUniformLocation('u_world_offset')

    for (const pass of passes) {
      const cols = pass.ixMax - pass.ixMin + 1
      const rows = pass.iyMax - pass.iyMin + 1
      const count = cols * rows
      if (count <= 0) continue

      gl.uniform2i(gridOriginLoc, pass.ixMin, pass.iyMin)
      gl.uniform1i(gridColsLoc, cols)
      gl.uniform1f(worldOffsetLoc, pass.worldOffset)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    }

    gl.bindVertexArray(null)
    gl.disable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
  }

  private bindArrowUniforms(
    program: ShaderProgram,
    view: GeographicArrowView,
    pixelRatio: number,
    level: { zCont: number; levelBase: number; cellSize: number },
    globeWeight: number
  ): void {
    const gl = this.gl
    const opts = this._options

    bindTexture(program, 'u_velocity_values', 0, this.velocityTexture!)
    const colormapTex = this.colormapTexture ?? this.fallbackColormapTexture
    if (colormapTex) {
      bindTexture(program, 'u_colormap_texture', 1, colormapTex)
    }
    this.fieldMeta!.setUniforms(program, 'u_velocity_grid')
    if (this.programs.isBlended && this.fieldMetaTo && this.velocityTextureTo) {
      bindTexture(program, 'u_velocity_values_to', 2, this.velocityTextureTo)
      this.fieldMetaTo.setUniforms(program, 'u_velocity_grid_to')
      gl.uniform1f(
        program.getUniformLocation('u_velocity_blend'),
        this._velocityBlend
      )
      const sameLoc = program.findUniformLocation('u_same_velocity_grid')
      if (sameLoc) {
        gl.uniform1i(
          sameLoc,
          sameRegularGridGeometry(this.fieldMeta!, this.fieldMetaTo) ? 1 : 0
        )
      }
    }
    setProjectionUniforms(program, view.projectionData)

    const useUniformColor = opts.color !== undefined || this.colormap === null
    gl.uniform1i(
      program.getUniformLocation('u_use_uniform_color'),
      useUniformColor ? 1 : 0
    )
    gl.uniform4f(
      program.getUniformLocation('u_uniform_color'),
      ...this.uniformColor
    )
    gl.uniform1f(program.getUniformLocation('u_opacity'), opts.opacity)
    gl.uniform1f(
      program.getUniformLocation('u_colormap_start'),
      this.colormap ? this.colormap.start : 0
    )
    gl.uniform1f(
      program.getUniformLocation('u_colormap_end'),
      this.colormap ? this.colormap.end : 1
    )

    gl.uniform1f(program.getUniformLocation('u_cell_size'), level.cellSize)
    gl.uniform1f(program.getUniformLocation('u_z_cont'), level.zCont)
    gl.uniform1i(program.getUniformLocation('u_level_base'), level.levelBase)
    gl.uniform1f(program.getUniformLocation('u_globe_weight'), globeWeight)

    gl.uniform2f(
      program.getUniformLocation('u_viewport_size'),
      this.width,
      this.height
    )
    gl.uniform1f(
      program.getUniformLocation('u_metres_per_pixel'),
      view.metresPerPixel
    )
    gl.uniform1f(program.getUniformLocation('u_pixel_ratio'), pixelRatio)

    const minLength = opts.minLengthPx * pixelRatio
    const maxLength = Math.max(opts.maxLengthPx, opts.minLengthPx) * pixelRatio
    const maxSpeed = opts.maxSpeed ?? (this.colormap ? this.colormap.end : 1)

    gl.uniform1f(program.getUniformLocation('u_min_length'), minLength)
    gl.uniform1f(program.getUniformLocation('u_max_length'), maxLength)
    gl.uniform1f(
      program.getUniformLocation('u_stroke_width'),
      opts.strokeWidthPx * pixelRatio
    )
    gl.uniform1f(program.getUniformLocation('u_head_scale'), opts.headScale)
    gl.uniform1f(
      program.getUniformLocation('u_halo_width'),
      opts.haloWidthPx * pixelRatio
    )
    gl.uniform4f(program.getUniformLocation('u_halo_color'), ...this.haloColor)
    gl.uniform1f(program.getUniformLocation('u_min_speed'), opts.minSpeed)
    gl.uniform1f(program.getUniformLocation('u_max_speed'), maxSpeed)
    gl.uniform1f(
      program.getUniformLocation('u_speed_exponent'),
      opts.speedExponent
    )
    gl.uniform1i(
      program.getUniformLocation('u_calm_style'),
      opts.calmStyle === 'dot' ? 1 : 0
    )
  }

  destruct(): void {
    const gl = this.gl
    this._isInitialised = false
    gl.useProgram(null)
    this.programs.destruct()
    if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer)
    if (this.quadVertexArray) gl.deleteVertexArray(this.quadVertexArray)
    if (this.colormapTexture) gl.deleteTexture(this.colormapTexture)
    if (this.fallbackColormapTexture) {
      gl.deleteTexture(this.fallbackColormapTexture)
    }
    if (this.ownsVelocityTexture && this.velocityTexture) {
      gl.deleteTexture(this.velocityTexture)
    }
    if (
      this.ownsVelocityTextureTo &&
      this.velocityTextureTo &&
      this.velocityTextureTo !== this.velocityTexture
    ) {
      gl.deleteTexture(this.velocityTextureTo)
    }
    this.quadBuffer = null
    this.quadVertexArray = null
    this.colormapTexture = null
    this.fallbackColormapTexture = null
    this.velocityTexture = null
    this.velocityTextureTo = null
    this.ownsVelocityTexture = false
    this.ownsVelocityTextureTo = false
    this.field = null
    this.fieldTo = null
    this._velocityBlend = 0
    this.fieldMeta = null
    this.fieldMetaTo = null
    this.fieldBounds = null
    this.view = null
  }

  private syncParsedColors(): void {
    this.uniformColor =
      this._options.color !== undefined
        ? parseCssRgbaColor(this._options.color)
        : [1, 1, 1, 1]
    this.haloColor = parseCssRgbaColor(this._options.haloColor)
  }
}
