import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map
} from 'maplibre-gl'

import type { Colormap } from '../utils/colormap'
import { clampVelocityBlend } from '../utils/field-program'
import { StyleWatch } from '../utils/style-watch'
import type { MercatorBounds } from './domain-mesh'
import { visibleWorldCopies } from './layer'
import {
  resolveVelocityFieldMetadata,
  type GeographicVelocityField
} from './regular-velocity-chunk'
import {
  GeographicArrowVisualiser,
  computeDyadicLevel,
  resolveArrowOptions,
  type GeographicArrowOptions
} from './arrow-visualiser'

export interface GeographicArrowLayerOptions {
  /** Optional colour map; required unless `arrowOptions.color` is set. */
  colormap?: Colormap
  /** Arrow spacing, length scaling, colour, and halo options. */
  arrowOptions?: GeographicArrowOptions
}

const MAX_MERCATOR_LATITUDE = 85.05112878
const VIEW_SAMPLE_GRID_SIZE = 9
const DEFAULT_SPACING_PX = 36
const MAPLIBRE_TILE_SIZE = 512

/**
 * A MapLibre custom layer that renders static stream vector arrows in
 * geographic mode.
 *
 * Arrows are placed on a world-anchored dyadic Web Mercator lattice keyed off
 * the map zoom level, so arrow positions never shift when panning and refine
 * smoothly as the map zooms. It works across all MapLibre projections
 * (Mercator, globe, and the transition between them) and does not run an idle
 * animation loop — repaints happen only when the camera moves or when the
 * velocity field, colormap, or options change.
 *
 * @example
 * ```ts
 * const layer = new GeographicArrowLayer('wind-arrows', {
 *   colormap,
 *   arrowOptions: { spacingPx: 36, minLengthPx: 10, maxLengthPx: 28, haloWidthPx: 1.5 }
 * })
 * map.addLayer(layer, firstSymbolLayerId)
 * layer.setVelocityField(RegularVelocityChunk.fromComponents(grid, u, v))
 * ```
 */
export class GeographicArrowLayer implements CustomLayerInterface {
  readonly type = 'custom'
  readonly renderingMode = '2d'

  private map: Map | null = null
  private styleWatch: StyleWatch | null = null
  private _visualiser: GeographicArrowVisualiser | null = null
  private field: GeographicVelocityField | null = null
  private fieldTo: GeographicVelocityField | null = null
  private velocityBlend = 0
  private colormap: Colormap | undefined
  private arrowOptions: GeographicArrowOptions

  private previousMatrix: Float64Array | null = null
  private previousTransition = Number.NaN
  private previousVariant = ''
  private previousWidth = 0
  private previousHeight = 0
  private isViewStale = true

  private metresPerPixel = 1
  private pixelRatio = 1
  private zoom = 0
  private worldCopies: [number, number] = [0, 0]
  private visibleBounds: MercatorBounds | null = null

  constructor(
    readonly id: string,
    options: GeographicArrowLayerOptions = {}
  ) {
    this.colormap = options.colormap
    this.arrowOptions = { ...options.arrowOptions }
  }

  get visualiser(): GeographicArrowVisualiser | null {
    return this._visualiser
  }

  onAdd(map: Map, gl: WebGL2RenderingContext): void {
    // MapLibre does not call onRemove() when it replaces the whole style.
    if (this.map) this.onRemove()
    // Throws if the options are invalid, so nothing may be registered yet.
    const visualiser = new GeographicArrowVisualiser(
      gl,
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
      this.arrowOptions,
      () => map.triggerRepaint()
    )
    this.map = map
    this.styleWatch = new StyleWatch(map, () => this.onRemove())
    this._visualiser = visualiser
    this.isViewStale = true

    try {
      visualiser.initialise(this.colormap)
      if (this.field && this.fieldTo) {
        visualiser.setVelocityFields(this.field, this.fieldTo, this.velocityBlend)
      } else if (this.field) {
        visualiser.setVelocityField(this.field)
      }
      map.triggerRepaint()
    } catch (error) {
      console.error('Failed to initialise the arrow visualiser:', error)
    }
  }

  onRemove(): void {
    this.styleWatch?.stop()
    this.styleWatch = null
    this._visualiser?.destruct()
    this._visualiser = null
    this.map = null
    this.previousMatrix = null
    this.previousTransition = Number.NaN
    this.previousVariant = ''
    this.previousWidth = 0
    this.previousHeight = 0
    this.visibleBounds = null
  }

  /**
   * Resolves when the layer has been added and its visualiser is ready.
   *
   * Kept as a Promise-returning method to mirror `GeographicStreamlineLayer`.
   */
  waitForInitialisation(): Promise<void> {
    return Promise.resolve()
  }

  /**
   * Sets the velocity field and triggers a map repaint.
   *
   * Accepts either a CPU {@link RegularVelocityChunk} (uploaded once) or a
   * caller-owned {@link VelocityTextureField} (bound directly without taking
   * ownership). Always triggers a repaint, even when reusing the same
   * `WebGLTexture` handle updated in place.
   */
  setVelocityField(field: GeographicVelocityField): void {
    resolveVelocityFieldMetadata(field)
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      visualiser.setVelocityField(field)
    }
    this.field = field
    this.fieldTo = null
    this.velocityBlend = 0
    if (visualiser?.isInitialised) {
      this.map?.triggerRepaint()
    }
  }

  /**
   * Sets two velocity fields and a blend factor in `[0, 1]` for GPU time
   * interpolation and triggers a map repaint.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityFields(
    from: GeographicVelocityField,
    to: GeographicVelocityField,
    blend: number
  ): void {
    const clamped = clampVelocityBlend(blend)
    resolveVelocityFieldMetadata(from)
    resolveVelocityFieldMetadata(to)
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      visualiser.setVelocityFields(from, to, clamped)
    }
    this.field = from
    this.fieldTo = to
    this.velocityBlend = clamped
    if (visualiser?.isInitialised) {
      this.map?.triggerRepaint()
    }
  }

  /**
   * Updates only the GPU time-interpolation blend factor (`[0, 1]`) and
   * triggers a map repaint. Has no effect when only a single velocity field is
   * active or when the clamped blend value is unchanged.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityBlend(blend: number): void {
    const clamped = clampVelocityBlend(blend)
    if (!this.fieldTo || clamped === this.velocityBlend) return
    this.velocityBlend = clamped
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      visualiser.setVelocityBlend(clamped)
      this.map?.triggerRepaint()
    }
  }

  /** Sets the colour map and triggers a map repaint. */
  setColorMap(colormap: Colormap): void {
    this.colormap = colormap
    if (this._visualiser?.isInitialised) {
      this._visualiser.setColorMap(colormap)
      this.map?.triggerRepaint()
    }
  }

  /** Updates arrow styling options synchronously and triggers a map repaint. */
  setOptions(options: Partial<GeographicArrowOptions>): void {
    const arrowOptions = { ...this.arrowOptions, ...options }
    // Throws if an option is invalid; keep the previous options then.
    resolveArrowOptions(arrowOptions)
    this.arrowOptions = arrowOptions
    if (options.spacingPx !== undefined) this.isViewStale = true
    if (this._visualiser) {
      this._visualiser.setOptions(options)
      if (this._visualiser.isInitialised) {
        this.map?.triggerRepaint()
      }
    }
  }

  render(gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const map = this.map
    const visualiser = this._visualiser
    const field = this.field
    if (!map || !visualiser?.isInitialised || !field) return

    const width = gl.drawingBufferWidth
    const height = gl.drawingBufferHeight
    visualiser.setDimensions(width, height)

    const projectionData = args.defaultProjectionData
    const cameraChanged = this.hasViewChanged(
      projectionData.mainMatrix,
      projectionData.projectionTransition,
      args.shaderData.variantName,
      width,
      height
    )
    if (cameraChanged || this.isViewStale) {
      this.updateViewState(map, args, width)
      this.isViewStale = false
    }

    visualiser.setView({
      shaderData: args.shaderData,
      projectionData,
      zoom: this.zoom,
      pixelRatio: this.pixelRatio,
      metresPerPixel: this.metresPerPixel,
      worldCopies: this.worldCopies,
      visibleBounds: this.visibleBounds
    })

    visualiser.renderFrame()
  }

  private hasViewChanged(
    matrix: ArrayLike<number>,
    transition: number,
    variantName: string,
    width: number,
    height: number
  ): boolean {
    const previous = this.previousMatrix
    let isSame =
      previous !== null &&
      previous.length === matrix.length &&
      transition === this.previousTransition &&
      variantName === this.previousVariant &&
      width === this.previousWidth &&
      height === this.previousHeight
    for (let i = 0; isSame && i < matrix.length; i++) {
      isSame = previous![i] === matrix[i]
    }
    if (isSame) return false
    this.previousMatrix = Float64Array.from(matrix)
    this.previousTransition = transition
    this.previousVariant = variantName
    this.previousWidth = width
    this.previousHeight = height
    return true
  }

  private updateViewState(
    map: Map,
    args: CustomRenderMethodInput,
    width: number
  ): void {
    const canvas = map.getCanvas()
    const cssWidth = canvas.clientWidth
    const cssHeight = canvas.clientHeight
    this.pixelRatio = cssWidth > 0 ? width / cssWidth : 1
    this.zoom = map.getZoom()

    const cx = 0.5 * cssWidth
    const cy = 0.5 * cssHeight
    const left = map.unproject([cx - 0.5, cy])
    const right = map.unproject([cx + 0.5, cy])
    const metresPerCssPixel = left.distanceTo(right)
    if (Number.isFinite(metresPerCssPixel) && metresPerCssPixel > 0) {
      this.metresPerPixel = metresPerCssPixel / this.pixelRatio
    }

    const isGlobe = args.shaderData.variantName !== 'mercator'
    this.worldCopies = isGlobe
      ? [0, 0]
      : visibleWorldCopies(args.defaultProjectionData.mainMatrix)

    const spacingPx = this.arrowOptions.spacingPx ?? DEFAULT_SPACING_PX
    this.visibleBounds = computeVisibleMercatorBounds(
      map,
      cssWidth,
      cssHeight,
      isGlobe,
      this.zoom,
      spacingPx
    )
  }
}

function latitudeToMercatorY(lat: number): number {
  const clamped = Math.min(
    Math.max(lat, -MAX_MERCATOR_LATITUDE),
    MAX_MERCATOR_LATITUDE
  )
  const phi = (clamped * Math.PI) / 180
  return 0.5 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / (2 * Math.PI)
}

interface ViewportSampleSummary {
  minX: number
  maxX: number
  minY: number
  maxY: number
  skyCount: number
  unitXs: number[]
}

function sampleViewportPoint(
  map: Map,
  x: number,
  y: number
): { mx: number; my: number } | null {
  const location = map.unproject([x, y])
  if (!Number.isFinite(location.lng) || !Number.isFinite(location.lat)) {
    return null
  }
  const back = map.project(location)
  if (Math.hypot(back.x - x, back.y - y) > 2) return null
  return {
    mx: location.lng / 360 + 0.5,
    my: latitudeToMercatorY(location.lat)
  }
}

function sampleViewportMercator(
  map: Map,
  cssWidth: number,
  cssHeight: number,
  isGlobe: boolean
): ViewportSampleSummary {
  const unitXs: number[] = []
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let skyCount = 0

  const last = VIEW_SAMPLE_GRID_SIZE - 1
  for (let row = 0; row < VIEW_SAMPLE_GRID_SIZE; row++) {
    const y = (row / last) * cssHeight
    for (let col = 0; col < VIEW_SAMPLE_GRID_SIZE; col++) {
      const sample = sampleViewportPoint(map, (col / last) * cssWidth, y)
      if (!sample) {
        skyCount++
        continue
      }
      minX = Math.min(minX, sample.mx)
      maxX = Math.max(maxX, sample.mx)
      minY = Math.min(minY, sample.my)
      maxY = Math.max(maxY, sample.my)
      if (isGlobe) unitXs.push(sample.mx - Math.floor(sample.mx))
    }
  }

  return { minX, maxX, minY, maxY, skyCount, unitXs }
}

function findLargestCircularGap(sortedXs: number[]): {
  largestGap: number
  gapStart: number
  gapEnd: number
} {
  let largestGap = -1
  let gapStart = 0
  let gapEnd = 1
  for (let i = 0; i < sortedXs.length; i++) {
    const current = sortedXs[i]!
    const next = i + 1 < sortedXs.length ? sortedXs[i + 1]! : sortedXs[0]! + 1
    const gap = next - current
    if (gap > largestGap) {
      largestGap = gap
      gapStart = current
      gapEnd = next >= 1 ? next - 1 : next
    }
  }
  return { largestGap, gapStart, gapEnd }
}

function computeGlobeVisibleBounds(
  sample: ViewportSampleSummary,
  north: number,
  south: number,
  padFactor: number,
  cellMargin: number
): MercatorBounds {
  sample.unitXs.sort((a, b) => a - b)
  const { largestGap, gapStart, gapEnd } = findLargestCircularGap(sample.unitXs)

  if (largestGap < 0.2) {
    // Polar views wrap all longitudes; if the pole falls between grid samples,
    // extend north/south to the Mercator boundary so arrows around the pole are kept.
    return {
      west: 0,
      east: 1,
      north: sample.minY < 0.2 ? 0 : north,
      south: sample.maxY > 0.8 ? 1 : south
    }
  }

  const arcSpan = 1 - largestGap
  const padX = Math.max(arcSpan * padFactor, cellMargin)
  const west = gapEnd - padX
  const east = (gapStart < gapEnd ? gapStart + 1 : gapStart) + padX
  return { west, east, north, south }
}

/**
 * Estimates the visible Web Mercator bounds by sampling a coarse grid over the
 * viewport. Returns `null` when the full field domain should be used (for
 * example, when viewing the full globe from low zoom).
 */
export function computeVisibleMercatorBounds(
  map: Map,
  cssWidth: number,
  cssHeight: number,
  isGlobe: boolean,
  zoom: number,
  spacingPx: number
): MercatorBounds | null {
  if (cssWidth <= 0 || cssHeight <= 0) return null

  const { levelFine } = computeDyadicLevel(zoom, spacingPx)
  const cellMargin = (spacingPx * 2) / (MAPLIBRE_TILE_SIZE * 2 ** zoom)
  const sample = sampleViewportMercator(map, cssWidth, cssHeight, isGlobe)

  if (!Number.isFinite(sample.minX)) return null

  // At low zoom on the globe where the horizon is visible, the whole dyadic
  // lattice is tiny (<= 128 × 128), so letting the vertex shader cull behind
  // the horizon avoids clipping arrows near curved limbs or poles.
  if (isGlobe && sample.skyCount > 0 && levelFine <= 7) {
    return null
  }

  const padFactor = sample.skyCount > 0 ? 0.25 : 0.15
  const padY = Math.max((sample.maxY - sample.minY) * padFactor, cellMargin)
  const north = Math.max(0, sample.minY - padY)
  const south = Math.min(1, sample.maxY + padY)

  if (isGlobe) {
    return computeGlobeVisibleBounds(sample, north, south, padFactor, cellMargin)
  }

  const padX = Math.max((sample.maxX - sample.minX) * padFactor, cellMargin)
  return {
    west: sample.minX - padX,
    east: sample.maxX + padX,
    north,
    south
  }
}
