import { validateMaxDisplacement, validateTrailScale } from '../render/fade'
import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map
} from 'maplibre-gl'

import type { Colormap } from '../utils/colormap'
import type { StreamlineVisualiserOptions } from '../visualiser'
import {
  resolveVelocityFieldMetadata,
  type GeographicVelocityField
} from './regular-velocity-chunk'
import { GeographicStreamlineVisualiser, type SpawnTable } from './visualiser'

export interface GeographicStreamlineLayerOptions {
  numParticles: number
  colormap: Colormap
  visualiserOptions: StreamlineVisualiserOptions
  /** Cells per side of the spawn table; 32 by default. */
  spawnTableSize?: number
}

const MAX_MERCATOR_LATITUDE = 85.05112878
const DEFAULT_SPAWN_TABLE_SIZE = 32
// World copies that are considered at most, on either side of the primary one.
const MAX_WORLD_COPY = 3

/**
 * A MapLibre custom layer that animates particles in geographic mode.
 *
 * It works in every projection MapLibre supports, including the globe and the
 * transition between globe and Mercator. Unlike `WMSStreamlineLayer`, it does
 * not fetch anything: give it a field with {@link setVelocityField}. The field
 * covers its own domain, so panning and zooming need no new data, and
 * particles keep moving while the map moves.
 *
 * @example
 * ```ts
 * const layer = new GeographicStreamlineLayer('wind', {
 *   numParticles: 10000,
 *   colormap,
 *   visualiserOptions: { style: StreamlineStyle.LightParticlesOnMagnitude, ... }
 * })
 * map.addLayer(layer, firstSymbolLayerId)
 * layer.setVelocityField(RegularVelocityChunk.fromComponents(grid, u, v))
 * ```
 */
export class GeographicStreamlineLayer implements CustomLayerInterface {
  readonly type = 'custom'
  readonly renderingMode = '2d'

  private map: Map | null = null
  private _visualiser: GeographicStreamlineVisualiser | null = null
  private initialisation: Promise<void> | null = null
  private field: GeographicVelocityField | null = null

  private previousMatrix: Float64Array | null = null
  private previousTransition = Number.NaN
  private isViewStale = true
  private isSpawnTableStale = true
  private wasSpawnTableRebuilt = false
  // Analytic globe sampling still requires a complete texture for the sampler.
  private spawnTable: SpawnTable = {
    width: 1,
    height: 1,
    data: new Float32Array(4)
  }
  private cssWidth = 0
  private cssHeight = 0
  private readonly cacheCanvasSize = (): void => {
    const canvas = this.map?.getCanvas()
    if (!canvas) return
    this.cssWidth = canvas.clientWidth
    this.cssHeight = canvas.clientHeight
    this.isViewStale = true
    this.wasSpawnTableRebuilt = false
  }
  private metresPerPixel = 1
  private worldCopies: [number, number] = [0, 0]
  private previousFrameTime: DOMHighResTimeStamp | null = null

  constructor(
    readonly id: string,
    private readonly options: GeographicStreamlineLayerOptions
  ) {
    validateTrailScale(options.visualiserOptions.trailResolutionScale)
    validateMaxDisplacement(options.visualiserOptions.maxDisplacement)
  }

  get visualiser(): GeographicStreamlineVisualiser | null {
    return this._visualiser
  }

  onAdd(map: Map, gl: WebGL2RenderingContext): void {
    this.map = map
    this.cacheCanvasSize()
    map.on('resize', this.cacheCanvasSize)
    const { numParticles, colormap, visualiserOptions } = this.options
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
      numParticles,
      visualiserOptions,
      () => map.triggerRepaint()
    )
    this._visualiser = visualiser
    this.isViewStale = true

    this.initialisation = visualiser.initialise(colormap).then(() => {
      // The layer may have been removed in the meantime.
      if (this._visualiser !== visualiser) return
      if (this.field) visualiser.setVelocityField(this.field, true)
      visualiser.start()
      map.triggerRepaint()
    })
    this.initialisation.catch(error =>
      console.error('Failed to initialise the streamline visualiser:', error)
    )
  }

  onRemove(): void {
    this._visualiser?.destruct()
    this._visualiser = null
    this.map?.off('resize', this.cacheCanvasSize)
    this.map = null
    this.previousMatrix = null
    this.wasSpawnTableRebuilt = false
    this.previousFrameTime = null
  }

  /** Resolves when the layer has been added and its visualiser is ready. */
  async waitForInitialisation(): Promise<void> {
    await this.initialisation
  }

  /**
   * Sets the velocity field.
   *
   * Accepts either a CPU {@link RegularVelocityChunk} (uploaded once) or a
   * caller-owned {@link VelocityTextureField} (bound directly without taking
   * ownership). Because the spawn table is purely geometric, updating the
   * velocity field does not invalidate or rebuild it.
   *
   * @param field the new field.
   * @param doResetParticles whether to restart all particles; when false
   *   (the default), particles move on in the new field, e.g. for a new time.
   */
  setVelocityField(
    field: GeographicVelocityField,
    doResetParticles: boolean = false
  ): void {
    resolveVelocityFieldMetadata(field)
    this.field = field
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      visualiser.setVelocityField(field, doResetParticles)
      this.map?.triggerRepaint()
    }
  }

  setColorMap(colormap: Colormap): void {
    this.options.colormap = colormap
    if (this._visualiser?.isInitialised) this._visualiser.setColorMap(colormap)
  }

  setNumParticles(numParticles: number): void {
    this.options.numParticles = numParticles
    this._visualiser?.setNumParticles(numParticles)
  }

  async setVisualiserOptions(
    options: Partial<StreamlineVisualiserOptions>
  ): Promise<void> {
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    this.options.visualiserOptions = {
      ...this.options.visualiserOptions,
      ...options
    }
    if (this._visualiser?.isInitialised) {
      await this._visualiser.updateOptions(options)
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
    const globe = projectionData.projectionTransition > 0.999
    const cameraChanged = this.updateCamera(
      projectionData.mainMatrix,
      projectionData.projectionTransition
    )
    if (cameraChanged || this.isViewStale) {
      this.updateScale(map, args, width)
      this.isSpawnTableStale = true
      this.isViewStale = false
    }
    // Rebuilding the spawn table takes about 2 ms, so while the camera moves
    // it is rebuilt every other frame; particles that spawn off screen from a
    // table one frame old are respawned in the next step.
    if (
      !globe &&
      this.isSpawnTableStale &&
      (!cameraChanged || !this.wasSpawnTableRebuilt)
    ) {
      this.spawnTable = buildSpawnTable(
        map,
        this.cssWidth,
        this.cssHeight,
        this.options.spawnTableSize ?? DEFAULT_SPAWN_TABLE_SIZE,
        this.countCopies(args),
        this.spawnTable.data
      )
      this.isSpawnTableStale = false
      this.wasSpawnTableRebuilt = true
    } else {
      this.wasSpawnTableRebuilt = false
    }

    visualiser.setView({
      shaderData: args.shaderData,
      projectionData,
      metresPerPixel: this.metresPerPixel,
      spawnTable: this.spawnTable,
      worldCopies: this.worldCopies,
      cameraChanged
    })

    const now = performance.now()
    const dt = this.previousFrameTime
      ? (now - this.previousFrameTime) / 1000
      : 1 / 60
    this.previousFrameTime = now

    visualiser.renderFrame(dt)

    // Keep animating.
    map.triggerRepaint()
  }

  /** Returns whether the camera changed since the previous frame. */
  private updateCamera(matrix: ArrayLike<number>, transition: number): boolean {
    const previous = this.previousMatrix
    let isSame =
      previous?.length === matrix.length &&
      transition === this.previousTransition
    for (let i = 0; isSame && i < matrix.length; i++) {
      isSame = previous![i] === matrix[i]
    }
    if (isSame) return false
    if (previous?.length !== matrix.length) {
      this.previousMatrix = Float64Array.from(matrix)
    } else {
      previous.set(matrix)
    }
    this.previousTransition = transition
    return true
  }

  /** Updates the scale at the view centre and the visible world copies. */
  private updateScale(
    map: Map,
    args: CustomRenderMethodInput,
    width: number
  ): void {
    const { cssWidth, cssHeight } = this
    const pixelRatio = cssWidth > 0 ? width / cssWidth : 1

    // Scale at the view centre, in a way that works in any projection.
    const cx = 0.5 * cssWidth
    const cy = 0.5 * cssHeight
    const left = map.unproject([cx - 0.5, cy])
    const right = map.unproject([cx + 0.5, cy])
    const metresPerCssPixel = left.distanceTo(right)
    if (metresPerCssPixel > 0) {
      this.metresPerPixel = metresPerCssPixel / pixelRatio
    }

    this.worldCopies =
      args.shaderData.variantName === 'mercator'
        ? visibleWorldCopies(args.defaultProjectionData.mainMatrix)
        : [0, 0]
  }

  /** Returns how many world copies show a location, for the spawn table. */
  private countCopies(
    args: CustomRenderMethodInput
  ): (lng: number, lat: number) => number {
    if (args.shaderData.variantName !== 'mercator') return () => 1
    const matrix = args.defaultProjectionData.mainMatrix
    const worldCopies = this.worldCopies
    return (lng, lat) => countCopiesOnScreen(matrix, lng, lat, worldCopies)
  }
}

/**
 * Builds the purely geometric table that maps the screen to the sphere. A cell
 * is valid if the location under its centre projects back onto it (which
 * rejects sky and space around the globe) and lies within Web Mercator's
 * latitudes. Velocity validity is evaluated on the GPU so this table depends
 * only on the camera and world copies.
 *
 * Particles are drawn in every world copy that shows them, so a location shown
 * n times would get n times the particles; its cells accept spawns with
 * probability 1 / n instead.
 */
export function buildSpawnTable(
  map: Map,
  cssWidth: number,
  cssHeight: number,
  size: number,
  countCopies: (lng: number, lat: number) => number = () => 1,
  buffer?: Float32Array
): SpawnTable {
  // A fresh wrapper signals a revision to setView, even when storage is reused.
  const length = 4 * size * size
  const data =
    buffer?.length === length ? buffer.fill(0) : new Float32Array(length)
  const point: [number, number] = [0, 0]
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const x = ((column + 0.5) / size) * cssWidth
      const y = ((row + 0.5) / size) * cssHeight
      point[0] = x
      point[1] = y
      const location = map.unproject(point)
      const back = map.project(location)
      if (Math.hypot(back.x - x, back.y - y) > 1) continue
      if (Math.abs(location.lat) > MAX_MERCATOR_LATITUDE) continue

      const lon = (location.lng * Math.PI) / 180
      const lat = (location.lat * Math.PI) / 180
      const numCopies = Math.max(countCopies(location.lng, location.lat), 1)
      const offset = 4 * (row * size + column)
      const cosLat = Math.cos(lat)
      data[offset] = cosLat * Math.cos(lon)
      data[offset + 1] = cosLat * Math.sin(lon)
      data[offset + 2] = Math.sin(lat)
      data[offset + 3] = 1 / numCopies
    }
  }
  return { width: size, height: size, data }
}

/** Column-major Mercator matrix applied to (x, y, 0, 1). */
function clipComponent(
  matrix: ArrayLike<number>,
  row: number,
  x: number,
  y: number
): number {
  return matrix[row]! * x + matrix[row + 4]! * y + matrix[row + 12]!
}

/** Counts the world copies in which a location is on screen (Mercator). */
export function countCopiesOnScreen(
  matrix: ArrayLike<number>,
  lng: number,
  lat: number,
  [min, max]: [number, number]
): number {
  const wrappedLng = lng - 360 * Math.floor((lng + 180) / 360)
  const x = wrappedLng / 360 + 0.5
  const phi = (lat * Math.PI) / 180
  const y = 0.5 - Math.log(Math.tan(Math.PI / 4 + phi / 2)) / (2 * Math.PI)
  let count = 0
  for (let copy = min; copy <= max; copy++) {
    const clipX = clipComponent(matrix, 0, x + copy, y)
    const clipY = clipComponent(matrix, 1, x + copy, y)
    const w = clipComponent(matrix, 3, x + copy, y)
    if (w > 0 && Math.abs(clipX) <= w && Math.abs(clipY) <= w) count++
  }
  return count
}

/**
 * Returns the range of world copies (offsets in Web Mercator x) that may be
 * visible, from the Mercator projection matrix, for which `projectTile` maps
 * Web Mercator 0..1 to clip space.
 */
export function visibleWorldCopies(
  matrix: ArrayLike<number>
): [number, number] {
  let min = Infinity
  let max = -Infinity
  for (let copy = -MAX_WORLD_COPY; copy <= MAX_WORLD_COPY; copy++) {
    if (isCopyVisible(matrix, copy)) {
      min = Math.min(min, copy)
      max = Math.max(max, copy)
    }
  }
  return min <= max ? [min, max] : [0, 0]
}

function isCopyVisible(matrix: ArrayLike<number>, copy: number): boolean {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (let corner = 0; corner < 4; corner++) {
    const x = copy + (corner % 2)
    const y = Math.floor(corner / 2)
    const w = clipComponent(matrix, 3, x, y)
    // A corner behind the camera makes the screen extent unbounded.
    if (w <= 0) return true
    const screenX = clipComponent(matrix, 0, x, y) / w
    const screenY = clipComponent(matrix, 1, x, y) / w
    minX = Math.min(minX, screenX)
    maxX = Math.max(maxX, screenX)
    minY = Math.min(minY, screenY)
    maxY = Math.max(maxY, screenY)
  }
  // Exclude copies that only touch the screen edge.
  return minX < 1 && maxX > -1 && minY < 1 && maxY > -1
}
