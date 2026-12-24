import { AnimationOverlay } from '../render/animation-overlay'
import { validateMaxDisplacement, validateTrailScale } from '../render/fade'
import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  Map
} from 'maplibre-gl'

import type { Colormap } from '../utils/colormap'
import { clampVelocityBlend } from '../utils/field-program'
import { StyleWatch } from '../utils/style-watch'
import type { StreamlineVisualiserOptions } from '../visualiser'
import {
  isMultiGridField, type StreamlineVelocityField
} from './velocity-field'
import { resolveVelocityFieldMetadata } from './regular-velocity-chunk'
import { GeographicStreamlineVisualiser, type SpawnTable } from './visualiser'

export interface GeographicStreamlineLayerOptions {
  numParticles: number
  colormap: Colormap
  visualiserOptions: StreamlineVisualiserOptions
  /** Cells per side of the spawn table; 32 by default. */
  spawnTableSize?: number
  /**
   * Animate on a dedicated canvas, so that MapLibre does not redraw the map in
   * every frame. The canvas lies above all map layers, including labels.
   * Defaults to false.
   */
  overlay?: boolean
  /** Optional positive frame-rate limit for overlay mode; `maxFps` by default. */
  overlayMaxFps?: number
  /**
   * Optional positive limit on the frame rate of the animation. Without
   * `overlay`, it limits how often the layer makes MapLibre redraw the map.
   * Frames that MapLibre draws for other reasons, such as a moving camera, are
   * not limited, so that the particles stay aligned with the map.
   */
  maxFps?: number
}

/** The part of MapLibre's render input that depends on the camera. */
type CameraInput = Pick<
  CustomRenderMethodInput,
  'shaderData' | 'defaultProjectionData'
>

const MAX_MERCATOR_LATITUDE = 85.05112878
const DEFAULT_SPAWN_TABLE_SIZE = 32
// World copies that are considered at most, on either side of the primary one.
const MAX_WORLD_COPY = 3
// Request a delayed repaint slightly before it is due: a timer that fires just
// after a display refresh would postpone the frame to the next one.
const REPAINT_MARGIN_MS = 4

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
  private field: StreamlineVelocityField | null = null
  private fieldTo: StreamlineVelocityField | null = null
  private velocityBlend = 0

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

  private gl: WebGL2RenderingContext | null = null
  private overlay: AnimationOverlay | null = null
  private styleWatch: StyleWatch | null = null
  // The camera of the latest map frame, for drawing overlay frames in between.
  private camera: CameraInput | null = null
  private repaintTimer: ReturnType<typeof setTimeout> | undefined
  private repaintDue = -Infinity

  constructor(
    readonly id: string,
    private readonly options: GeographicStreamlineLayerOptions
  ) {
    validateTrailScale(options.visualiserOptions.trailResolutionScale)
    for (const name of ['overlayMaxFps', 'maxFps'] as const) {
      const fps = options[name]
      if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0)) {
        throw new RangeError(`${name} must be positive and finite.`)
      }
    }
    validateMaxDisplacement(options.visualiserOptions.maxDisplacement)
  }

  get visualiser(): GeographicStreamlineVisualiser | null {
    return this._visualiser
  }

  /**
   * The WebGL context that the layer draws with, or null if it is not on a map.
   *
   * In overlay mode this is not the map's context. The texture of a
   * {@link VelocityTextureField} must belong to this context, and adding the
   * layer to a map again creates a new one.
   */
  get context(): WebGL2RenderingContext | null {
    return this.gl
  }

  onAdd(map: Map, gl: WebGL2RenderingContext): void {
    // MapLibre does not call onRemove() when it replaces the whole style.
    if (this.map) this.onRemove()
    this.map = map
    this.styleWatch = new StyleWatch(map, () => this.onRemove())
    this.cacheCanvasSize()
    map.on('resize', this.cacheCanvasSize)
    const { numParticles, colormap, visualiserOptions } = this.options
    if (this.options.overlay) {
      try {
        this.overlay = new AnimationOverlay(
          map,
          () => {
            if (this.camera) this.drawFrame(this.camera)
          },
          this.styleWatch,
          this.options.overlayMaxFps ?? this.options.maxFps
        )
      } catch (error) {
        // There is no WebGL2 context for the overlay.
        this.onRemove()
        throw error
      }
    }
    this.gl = this.overlay?.gl ?? gl
    const visualiser = new GeographicStreamlineVisualiser(
      this.gl,
      this.gl.drawingBufferWidth,
      this.gl.drawingBufferHeight,
      numParticles,
      visualiserOptions,
      this.requestFrame,
      !!this.overlay
    )
    this._visualiser = visualiser
    this.isViewStale = true

    this.initialisation = visualiser.initialise(colormap).then(() => {
      // The layer may have been removed in the meantime.
      if (this._visualiser !== visualiser) return
      // Start first, so that an unusable field does not block a later one.
      visualiser.start()
      const field = this.field
      if (!field) return
      try {
        this.checkTextureContext(field)
        if (this.fieldTo) {
          this.checkTextureContext(this.fieldTo)
          visualiser.setVelocityFields(
            field,
            this.fieldTo,
            this.velocityBlend,
            true
          )
        } else {
          visualiser.setVelocityField(field, true)
        }
      } catch (error) {
        this.field = null
        this.fieldTo = null
        this.velocityBlend = 0
        throw error
      }
      this.requestFrame()
    })
    this.initialisation.catch(error =>
      console.error('Failed to initialise the streamline visualiser:', error)
    )
  }

  onRemove(): void {
    this.styleWatch?.stop()
    this.styleWatch = null
    clearTimeout(this.repaintTimer)
    this.repaintTimer = undefined
    this.repaintDue = -Infinity
    this._visualiser?.destruct()
    this._visualiser = null
    if (this.overlay) {
      this.overlay.destruct()
      this.overlay = null
      // A texture is lost together with the overlay's context.
      const lostFrom = Boolean(this.field && 'texture' in this.field)
      const lostTo = Boolean(this.fieldTo && 'texture' in this.fieldTo)
      if (lostFrom) this.field = null
      if (lostFrom || lostTo) {
        this.fieldTo = null
        this.velocityBlend = 0
      }
    }
    this.gl = null
    this.camera = null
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
    field: StreamlineVelocityField,
    doResetParticles: boolean = false
  ): void {
    if (!isMultiGridField(field)) resolveVelocityFieldMetadata(field)
    this.checkTextureContext(field)
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      // If this throws, both keep the previous field.
      visualiser.setVelocityField(field, doResetParticles)
    }
    this.field = field
    this.fieldTo = null
    this.velocityBlend = 0
    if (visualiser?.isInitialised) this.requestFrame()
  }

  /**
   * Sets two velocity fields and a blend factor in `[0, 1]` for GPU time
   * interpolation. Call {@link setVelocityBlend} to scrub between them without
   * re-uploading textures.
   *
   * Curvilinear and nested field pairs must have the same number of slots and
   * share the same {@link CurvilinearGrid} instance for every curvilinear slot.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityFields(
    from: StreamlineVelocityField,
    to: StreamlineVelocityField,
    blend: number,
    doResetParticles: boolean = false
  ): void {
    const clamped = clampVelocityBlend(blend)
    if (!isMultiGridField(from)) resolveVelocityFieldMetadata(from)
    if (!isMultiGridField(to)) resolveVelocityFieldMetadata(to)
    this.checkTextureContext(from)
    this.checkTextureContext(to)
    const visualiser = this._visualiser
    if (visualiser?.isInitialised) {
      visualiser.setVelocityFields(from, to, clamped, doResetParticles)
    }
    this.field = from
    this.fieldTo = to
    this.velocityBlend = clamped
    if (visualiser?.isInitialised) this.requestFrame()
  }

  /**
   * Updates only the GPU time-interpolation blend factor (`[0, 1]`) and
   * requests a frame. Has no effect when only a single velocity field is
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
      this.requestFrame()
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

  render(_gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    if (!this._visualiser?.isInitialised || !this.field) return
    if (this.overlay) {
      this.renderOverlay(this.overlay, args)
      return
    }
    this.drawFrame(args)
    this.scheduleRepaint()
  }

  /** Lets the overlay follow the map frame that MapLibre is drawing. */
  private renderOverlay(overlay: AnimationOverlay, args: CameraInput): void {
    const { mainMatrix, projectionTransition } = args.defaultProjectionData
    const resized = overlay.resize()
    if (resized) this.isViewStale = true
    const isCurrent =
      overlay.isAnimating &&
      !resized &&
      this.camera?.shaderData.variantName === args.shaderData.variantName &&
      this.isSameCamera(mainMatrix, projectionTransition)
    if (!isCurrent) this.camera = copyCamera(args)
    overlay.markVisible(!isCurrent)
  }

  /** Makes sure that a frame is drawn soon. */
  private readonly requestFrame = (): void => {
    // A visible overlay draws by itself, without redrawing the map.
    if (this.overlay?.isAnimating) this.overlay.requestDraw()
    else this.map?.triggerRepaint()
  }

  /** Keeps animating, at the maximum frame rate if there is one. */
  private scheduleRepaint(): void {
    const { maxFps } = this.options
    if (maxFps === undefined) {
      this.map?.triggerRepaint()
      return
    }
    const interval = 1000 / maxFps
    // The time of the display refresh, which does not depend on how long the
    // layers below took.
    const now = Number(document.timeline.currentTime ?? performance.now())
    // Count from when the frame was due rather than drawn, so that the average
    // rate is right if the interval is not a multiple of the refresh interval.
    const isOnSchedule =
      now >= this.repaintDue - REPAINT_MARGIN_MS &&
      now < this.repaintDue + interval
    this.repaintDue = (isOnSchedule ? this.repaintDue : now) + interval
    clearTimeout(this.repaintTimer)
    this.repaintTimer = setTimeout(
      () => this.map?.triggerRepaint(),
      this.repaintDue - REPAINT_MARGIN_MS - performance.now()
    )
  }

  /**
   * Textures cannot be shared between contexts, so in overlay mode a texture
   * of the map's context would silently draw nothing.
   */
  private checkTextureContext(field: StreamlineVelocityField): void {
    if (
      this.overlay &&
      'texture' in field &&
      !this.overlay.gl.isTexture(field.texture)
    ) {
      throw new Error(
        "In overlay mode, a velocity texture must belong to the layer's own WebGL context (`layer.context`)."
      )
    }
  }

  private drawFrame(args: CameraInput): void {
    const map = this.map
    const gl = this.gl
    const visualiser = this._visualiser
    if (!map || !gl || !visualiser?.isInitialised || !this.field) return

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
  }

  private isSameCamera(matrix: ArrayLike<number>, transition: number): boolean {
    const previous = this.previousMatrix
    let isSame =
      previous?.length === matrix.length &&
      transition === this.previousTransition
    for (let i = 0; isSame && i < matrix.length; i++) {
      isSame = previous![i] === matrix[i]
    }
    return isSame
  }

  /** Returns whether the camera changed since the previous frame. */
  private updateCamera(matrix: ArrayLike<number>, transition: number): boolean {
    if (this.isSameCamera(matrix, transition)) return false
    const previous = this.previousMatrix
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
    args: CameraInput,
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
    args: CameraInput
  ): (lng: number, lat: number) => number {
    if (args.shaderData.variantName !== 'mercator') return () => 1
    const matrix = args.defaultProjectionData.mainMatrix
    const worldCopies = this.worldCopies
    return (lng, lat) => countCopiesOnScreen(matrix, lng, lat, worldCopies)
  }
}

/** Copies the camera, since MapLibre may reuse its arrays for the next frame. */
function copyCamera(args: CameraInput): CameraInput {
  const data = args.defaultProjectionData
  return {
    shaderData: { ...args.shaderData },
    defaultProjectionData: {
      ...data,
      mainMatrix: Float64Array.from(data.mainMatrix),
      fallbackMatrix: Float64Array.from(data.fallbackMatrix),
      tileMercatorCoords: [...data.tileMercatorCoords],
      clippingPlane: [...data.clippingPlane]
    }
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
