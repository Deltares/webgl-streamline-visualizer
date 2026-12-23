import { AnimationOverlay } from './render/animation-overlay'
import { validateMaxDisplacement, validateTrailScale } from './render/fade'
import { debounce } from './utils/debounce'
import { StyleWatch } from './utils/style-watch'
import {
  type CustomLayerInterface,
  LngLat,
  LngLatBounds,
  type Map,
  MercatorCoordinate
} from 'maplibre-gl'
import type { StreamlineStyle } from './render'
import type { BoundingBoxScaling } from './render/final'
import type { Colormap } from './utils/colormap'
import {
  type EnsembleSelection,
  type TransformRequestFunction,
  fetchWMSAvailableTimesAndElevations,
  fetchWMSColormap,
  fetchWMSVelocityField
} from './utils/wms'
import {
  type StreamlineVisualiserOptions,
  type TrailParticleOptions,
  StreamlineVisualiser
} from './visualiser'

export interface WMSStreamlineLayerOptions {
  /** Animate above all map layers on a dedicated canvas. Defaults to false. */
  overlay?: boolean
  /** Optional positive frame-rate limit for overlay mode. */
  overlayMaxFps?: number
  baseUrl: string
  layer: string
  style?: string
  useDisplayUnits?: boolean
  useLastValue?: boolean
  streamlineStyle: StreamlineStyle
  numParticles: number
  particleSize: number
  speedFactor: number
  fadeAmountPerSecond: number
  downsampleFactorWMS?: number
  /**
   * Accuracy of the trails, in CSS pixels; 1 by default. Trails consist of
   * segments of at most 8 times this length, up to 8 CSS pixels, or this length
   * if larger. Larger values render faster, but follow curved flow less closely.
   */
  maxDisplacement?: number
  maxAge?: number
  /**
   * Maximum frame time step in seconds used for particle propagation, trail
   * fading, and density updates; 0.1 by default. Set to `Infinity` to disable
   * clamping.
   */
  maxDt?: number
  /**
   * Trail texture size relative to the drawing buffer: a number in (0, 1], 1 by
   * default, or `'auto'`. Lower values render faster but give softer trails.
   * `'auto'` is `min(1, 1 / devicePixelRatio)`, raised where needed to keep
   * particles at least two trail texels wide. A new texture size clears the trails.
   */
  trailResolutionScale?: number | 'auto'
  growthRate?: number
  speedExponent?: number
  particleColor?: string
  spriteUrl?: URL
  trailParticleOptions?: TrailParticleOptions
  transformRequest?: TransformRequestFunction
  particleOverlayOpacity?: number
  inflowSeeding?: boolean
  boundaryOverlay?: boolean
  adaptiveDensity?: boolean
  densityHeatmap?: boolean
}

function convertMapBoundsToEpsg3857BoundingBox(
  bounds: LngLatBounds
): [number, number, number, number] {
  // Converts weird normalised EPSG:3857 to actual EPSG:3857.
  const toMercator = (coords: LngLat): [number, number] => {
    // EPSG:3857 uses the WGS 84 semi-major axis (6378137 m) as its sphere radius.
    // World width is 2 * PI * radius; see https://epsg.io/3857.
    const mercatorWidth = 2 * Math.PI * 6378137
    const mercNorm = MercatorCoordinate.fromLngLat(coords)
    const x = (mercNorm.x - 0.5) * mercatorWidth
    const y = (0.5 - mercNorm.y) * mercatorWidth
    return [x, y]
  }
  const [xSW, ySW] = toMercator(bounds.getSouthWest())
  const [xNE, yNE] = toMercator(bounds.getNorthEast())

  return [xSW, ySW, xNE, yNE]
}

export class WMSStreamlineLayer implements CustomLayerInterface {
  public readonly renderingMode = '2d'
  public readonly type = 'custom'

  private overlay?: AnimationOverlay
  private styleWatch?: StyleWatch
  private readonly _id: string

  private map: Map | null
  private gl: WebGL2RenderingContext | null

  private readonly options: WMSStreamlineLayerOptions
  private _visualiser: StreamlineVisualiser | null
  private previousFrameTime: DOMHighResTimeStamp | null

  private boundingBoxWMS: [number, number, number, number] | null

  private times: string[]
  private elevationBounds: [number, number] | null

  private timeIndex: number
  private elevation: number | null
  private ensembleSelection: EnsembleSelection | null
  private colorScaleRange: [number, number] | null

  private timestamps: number[] = []
  private startup?: AbortController
  private velocityRequest?: AbortController
  private colorRequest?: AbortController
  private gpuReady?: Promise<void>
  private resolveReady!: (ready: boolean) => void
  private ready = this.createReadyPromise()
  private removed = false
  private listening = false
  private scalingDirty = true
  private dimensions?: [number, number]

  private createReadyPromise(): Promise<boolean> {
    return new Promise(resolve => {
      this.resolveReady = resolve
    })
  }

  private onLayerAdd: (() => void) | null
  private onStartLoading: (() => void) | null
  private onEndLoading: (() => void) | null
  // Pause rendering during map resizes; rendering will be continued by the
  // newly fetched velocity field.
  private readonly invalidateScaling = () => {
    this.scalingDirty = true
  }
  private readonly onResizeStart = () => {
    this.overlay?.resize()
    this.invalidateScaling()
    this._visualiser?.stop()
  }
  // Map moveend events are fired during resize animations, so we debounce the
  // callback to prevent too many velocity field updates from happening.
  private readonly debouncedOnMapMoveEnd = debounce(
    () => this.onMapMoveEnd(),
    100
  )
  private readonly onMapMoveStart = () => {
    this.debouncedOnMapMoveEnd.cancel()
    if (this.velocityRequest) {
      this.velocityRequest.abort()
      this.velocityRequest = undefined
      this.onEndLoading?.()
    }
  }

  constructor(id: string, options: WMSStreamlineLayerOptions) {
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    const fps = options.overlayMaxFps
    if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0)) {
      throw new RangeError('overlayMaxFps must be positive and finite.')
    }
    this._id = id

    this.map = null
    this.gl = null

    this.options = options
    this._visualiser = null
    this.previousFrameTime = null

    this.boundingBoxWMS = null

    this.times = []
    this.elevationBounds = null

    this.timeIndex = 0
    this.elevation = null
    this.ensembleSelection = null
    this.colorScaleRange = null

    this.onLayerAdd = null
    this.onStartLoading = null
    this.onEndLoading = null
  }

  get id(): string {
    return this._id
  }

  get visualiser(): StreamlineVisualiser | null {
    return this._visualiser
  }

  private get time(): string {
    if (this.times.length === 0) {
      throw new Error('No available times.')
    }
    const time = this.times[this.timeIndex]
    if (!time) {
      throw new Error(
        `Requested time index ${this.timeIndex} out of range; only ${this.times.length} times available.`
      )
    }
    return time
  }

  private get size(): [number, number] {
    if (!this.gl) throw new Error('Not initialised.')
    this.overlay?.resize()
    const width = this.gl.drawingBufferWidth
    const height = this.gl.drawingBufferHeight
    return [width, height]
  }

  onAdd(map: Map, gl: WebGL2RenderingContext) {
    // MapLibre does not call onRemove() when it replaces the whole style.
    if (this.map) this.onRemove()
    if (this.removed) this.ready = this.createReadyPromise()
    this.removed = false
    this.startup = undefined
    this.map = map
    this.styleWatch = new StyleWatch(map, () => this.onRemove())
    if (this.options.overlay) {
      try {
        this.overlay = new AnimationOverlay(map, () => this.drawFrame(), this.styleWatch, this.options.overlayMaxFps)
      } catch (error) {
        // There is no WebGL2 context for the overlay.
        this.onRemove()
        throw error
      }
    }
    this.gl = this.overlay?.gl ?? gl
    this._visualiser = this.createVisualiser(this.gl, this.options)

    this.times = []
    this.elevationBounds = null

    this.timeIndex = 0
    this.elevation = null
    this.ensembleSelection = null
    this.colorScaleRange = null

    if (this.onLayerAdd) {
      this.onLayerAdd()
      this.onLayerAdd = null
    }
  }

  onRemove(): void {
    this.removed = true
    this.styleWatch?.stop()
    this.styleWatch = undefined
    this.cancelRequests()
    this.resolveReady(false)
    this.boundingBoxWMS = null
    this.unlisten()
    this._visualiser?.destruct()
    this.overlay?.destruct()
    this.overlay = undefined
    this.gpuReady = undefined
    this.map = null
    this.gl = null
    this._visualiser = null
    this.previousFrameTime = null
  }

  private unlisten(): void {
    if (!this.listening) return
    this.map
      ?.off('move', this.invalidateScaling)
      .off('resize', this.onResizeStart)
      .off('movestart', this.onMapMoveStart)
      .off('moveend', this.debouncedOnMapMoveEnd)
    this.listening = false
  }

  render(): void {
    if (this.overlay) {
      if (this.boundingBoxWMS) this.overlay.markVisible()
      return
    }
    this.drawFrame()
  }

  private drawFrame(): void {
    if (!this.map || !this.boundingBoxWMS || !this._visualiser) {
      return
    }

    if (this.scalingDirty) {
      this._visualiser.setScaling(
        this.computeScaling(this.map.getBounds(), this.boundingBoxWMS)
      )
      this.scalingDirty = false
    }

    // The size only changes with the velocity field, but the device pixel ratio
    // can change on its own, e.g. when the window moves to another screen.
    if (this.dimensions) this._visualiser.setDimensions(...this.dimensions)

    // Determine time elapsed between this frame and the previous frame.
    const now = performance.now()
    const dt = this.previousFrameTime
      ? (now - this.previousFrameTime) / 1000
      : 1 / 60
    this.previousFrameTime = now

    // Render the streamline visualisation.
    this._visualiser?.renderFrame(dt)

    if (!this.overlay) this.map.triggerRepaint()
  }

  private computeScaling(
    bounds: LngLatBounds,
    box: [number, number, number, number]
  ): BoundingBoxScaling {
    const [xSWCur, ySWCur, xNECur, yNECur] =
      convertMapBoundsToEpsg3857BoundingBox(bounds)
    const [xSWWMS, ySWWMS, xNEWMS, yNEWMS] = box

    // Compute offset and scale of the new bounding box compared to the old one.
    // This is used to determine where to render the streamline visualisation in
    // clip coordinates.
    const widthWMS = xNEWMS - xSWWMS
    const widthCur = xNECur - xSWCur
    const heightWMS = yNEWMS - ySWWMS
    const heightCur = yNECur - ySWCur

    // Compute the offset based on the centre of the bounding box.
    const xCentreCur = 0.5 * (xSWCur + xNECur)
    const yCentreCur = 0.5 * (ySWCur + yNECur)
    const xCentreWMS = 0.5 * (xSWWMS + xNEWMS)
    const yCentreWMS = 0.5 * (ySWWMS + yNEWMS)

    const scaling: BoundingBoxScaling = {
      scaleX: widthWMS / widthCur,
      scaleY: heightWMS / heightCur,
      offsetX: (-2 * (xCentreCur - xCentreWMS)) / widthCur,
      offsetY: (-2 * (yCentreCur - yCentreWMS)) / heightCur
    }
    return scaling
  }

  once(_: 'add', callback: () => void): void {
    this.onLayerAdd = callback
  }

  on(event: 'start-loading' | 'end-loading', callback: () => void): void {
    if (event === 'start-loading') {
      this.onStartLoading = callback
    } else if (event === 'end-loading') {
      this.onEndLoading = callback
    }
  }

  async waitForInitialisation(signal?: AbortSignal): Promise<boolean> {
    if (!signal) return this.ready
    if (signal.aborted) return false
    return new Promise(resolve => {
      const cancel = () => resolve(false)
      signal.addEventListener('abort', cancel, { once: true })
      void this.ready.then(ready => {
        signal.removeEventListener('abort', cancel)
        resolve(ready)
      })
    })
  }

  private cancelRequests(): void {
    this.startup?.abort()
    this.colorRequest?.abort()
    this.onMapMoveStart()
  }

  async initialise(
    time?: Date,
    elevation?: number,
    ensembleSelection?: EnsembleSelection,
    colorScaleRange?: [number, number]
  ): Promise<void> {
    if (!this._visualiser || !this.map) throw new Error('Not added to a map.')

    if (this.startup) {
      this.cancelRequests()
      this.unlisten()
      this.boundingBoxWMS = null
      this.overlay?.hide()
      this.invalidateScaling()
      this.map.triggerRepaint()
      this.resolveReady(false)
      this.ready = this.createReadyPromise()
    }
    this.colorScaleRange = colorScaleRange ?? null
    this.startup = new AbortController()
    const { signal } = this.startup
    const { baseUrl, layer, style, transformRequest } = this.options
    try {
      const [colormap, response] = await Promise.all([
        fetchWMSColormap(
          baseUrl,
          layer,
          style,
          colorScaleRange,
          signal,
          transformRequest
        ),
        fetchWMSAvailableTimesAndElevations(
          baseUrl,
          layer,
          signal,
          transformRequest
        )
      ])
      if (signal.aborted) return
      this.times = response.times
      this.timestamps = this.times.map(value => Date.parse(value))
      this.elevationBounds = response.elevationBounds
      this.timeIndex = time ? this.findTimeIndex(time) : 0
      this.elevation = elevation ?? null
      this.ensembleSelection = ensembleSelection ?? null

      await this.prepareRenderer(this._visualiser, colormap, signal)
      if (signal.aborted) return
      this.listenForMoves()
      await this.updateVelocityField(true)
      if (signal.aborted) return
      this.resolveReady(true)
      this.map.triggerRepaint()
    } catch (error) {
      if (signal.aborted) return
      this.startup.abort()
      this.resolveReady(false)
      throw error
    }
  }

  private async prepareRenderer(
    visualiser: StreamlineVisualiser,
    colormap: Colormap,
    signal: AbortSignal
  ): Promise<void> {
    if (this.gpuReady) {
      await this.gpuReady
      if (signal.aborted) return
      visualiser.setColorMap(colormap)
    } else {
      this.gpuReady = visualiser.initialise(colormap).catch(error => {
        if (visualiser === this._visualiser && this.gl) {
          visualiser.destruct()
          this._visualiser = this.createVisualiser(this.gl, this.options)
          this.gpuReady = undefined
        }
        throw error
      })
      await this.gpuReady
      if (signal.aborted) return
    }
  }

  private listenForMoves(): void {
    if (!this.map || this.listening) return
    this.listening = true
    this.map.on('move', this.invalidateScaling)
    this.map.on('resize', this.onResizeStart)
    this.map.on('movestart', this.onMapMoveStart)
    this.map.on('moveend', this.debouncedOnMapMoveEnd)
  }

  async setWmsLayer(baseUrl: string, layer: string): Promise<void> {
    this.options.baseUrl = baseUrl
    this.options.layer = layer
    await this.initialise()
  }

  async setStyle(style: string): Promise<void> {
    this.options.style = style
    await this.updateColorMap()
  }

  async setTime(time: Date): Promise<void> {
    await this.setTimeIndex(this.findTimeIndex(time))
  }

  async setTimeIndex(index: number): Promise<void> {
    // No change, do not update.
    if (index === this.timeIndex) return

    if (index < 0 || index > this.times.length - 1) {
      throw new Error('Invalid time index.')
    }
    this.timeIndex = index
    // The velocity field update is abortable.
    await this.updateVelocityField(true)
  }

  async setElevation(elevation: number | null): Promise<void> {
    // No change, do not update.
    if (elevation === this.elevation) return

    if (elevation === null) {
      this.elevation = null
    } else {
      if (
        this.elevationBounds === null ||
        elevation < this.elevationBounds[0] ||
        elevation > this.elevationBounds[1]
      ) {
        throw new Error('Invalid elevation.')
      }
      this.elevation = elevation
    }
    // The velocity field update is abortable.
    await this.updateVelocityField(true)
  }

  async setEnsembleSelection(
    ensembleSelection: EnsembleSelection | null
  ): Promise<void> {
    // No change, do not update.
    if (
      ensembleSelection?.ensembleId === this.ensembleSelection?.ensembleId &&
      ensembleSelection?.ensembleMemberId ===
        this.ensembleSelection?.ensembleMemberId
    ) {
      return
    }
    this.ensembleSelection =
      ensembleSelection === null ? null : { ...ensembleSelection }
    await this.updateVelocityField(true)
  }

  async setColorScaleRange(
    colorScaleRange: [number, number] | null
  ): Promise<void> {
    // No change, do not update.
    if (colorScaleRange === null && this.colorScaleRange === null) return
    if (
      colorScaleRange !== null &&
      this.colorScaleRange !== null &&
      colorScaleRange[0] === this.colorScaleRange[0] &&
      colorScaleRange[1] === this.colorScaleRange[1]
    ) {
      return
    }

    this.colorScaleRange = colorScaleRange
    await this.updateColorMap()
  }

  setNumParticles(numParticles: number): void {
    this._visualiser?.setNumParticles(numParticles)
  }

  async setVisualiserOptions(
    options: Partial<StreamlineVisualiserOptions>
  ): Promise<void> {
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    if ('trailResolutionScale' in options) {
      this.options.trailResolutionScale = options.trailResolutionScale
    }
    await this._visualiser?.updateOptions(options)
  }

  async setDisplayUnits(useDisplayUnits: boolean | undefined): Promise<void> {
    // No change, do not update.
    if (useDisplayUnits === this.options.useDisplayUnits) return

    this.options.useDisplayUnits = useDisplayUnits

    await this.updateVelocityField(false)
  }

  async setUseLastValue(useLastValue: boolean): Promise<void> {
    // No change, do not update.
    if (useLastValue === this.options.useLastValue) return

    this.options.useLastValue = useLastValue

    await this.updateVelocityField(false)
  }

  private createVisualiser(
    gl: WebGL2RenderingContext,
    options: WMSStreamlineLayerOptions
  ): StreamlineVisualiser {
    if (!this.map) throw new Error('Not initialised.')

    const visualiserOptions =
      WMSStreamlineLayer.getVisualiserOptionsFromLayerOptions(options)
    const [width, height] = this.size
    return new StreamlineVisualiser(
      gl,
      width,
      height,
      this.options.numParticles,
      visualiserOptions,
      !!this.overlay
    )
  }

  private onMapMoveEnd(): void {
    const doResetParticles = true
    this.updateVelocityField(doResetParticles).catch(() =>
      console.error('Failed to update velocity field.')
    )
  }

  private async updateColorMap() {
    this.colorRequest?.abort()
    if (!this.startup || this.startup.signal.aborted) return
    this.colorRequest = new AbortController()
    const { signal } = this.colorRequest
    try {
      const colormap = await fetchWMSColormap(
        this.options.baseUrl,
        this.options.layer,
        this.options.style,
        this.colorScaleRange ?? undefined,
        signal,
        this.options.transformRequest
      )
      if (!signal.aborted && (await this.ready) && !signal.aborted)
        this._visualiser?.setColorMap(colormap)
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }

  private async updateVelocityField(doResetParticles: boolean): Promise<void> {
    if (!this.map) throw new Error('Not added to a map')
    if (!this.listening) return
    this.velocityRequest?.abort()
    if (this.map.isMoving()) {
      // Will be called again when the map stops moving.
      return
    }

    const alreadyLoading = !!this.velocityRequest
    this.velocityRequest = new AbortController()
    const { signal } = this.velocityRequest
    if (!alreadyLoading) this.onStartLoading?.()
    try {
      await this.loadVelocity(this.map, signal, doResetParticles)
    } catch (error) {
      if (signal.aborted) return
      console.error(
        'Failed to fetch WMS velocity field, or received empty image:',
        error
      )
      this._visualiser?.stop()
      this.boundingBoxWMS = null
      this.overlay?.hide()
    } finally {
      if (this.velocityRequest?.signal === signal) {
        this.velocityRequest = undefined
        this.onEndLoading?.()
      }
    }
  }

  private async loadVelocity(
    map: Map,
    signal: AbortSignal,
    doResetParticles: boolean
  ): Promise<void> {
    // Update the canvas size and dimensions for the visualiser. This is no-op
    // if the size has not changed.
    const [width, height] = this.size
    this._visualiser?.setDimensions(width, height)
    this.dimensions = [width, height]
    // Restart animation after setting the dimensions, so we can still show
    // some animation after resizing the canvas, with the old velocity field.
    this._visualiser?.start()

    // Make sure to get the bounds before we start the long wait for the WMS
    // layer, since the user may have moved the map while this fetch is
    // happening; this would cause the newly fetched WMS image to be placed at
    // the wrong coordinates.
    // The FEWS Web Mapping Service cannot handle bounding boxes larger than a
    // single earth, so we restrict ourselves to just the one earth. We also
    // need to reduce the width of the requested image by the appropriate
    // amount, as this size is not respected by FEWS WMS if the aspect ratio is
    // not OK.
    let factorWidth = 1
    let bounds = map.getBounds()
    const range = bounds.getEast() - bounds.getWest()
    if (range > 360) {
      factorWidth = 360 / range
      bounds = new LngLatBounds(
        new LngLat(0, bounds.getSouth()),
        new LngLat(360, bounds.getNorth())
      )
    }
    const boundingBox = convertMapBoundsToEpsg3857BoundingBox(bounds)

    const downsampleDimension = (length: number) => {
      const divisor = this.options.downsampleFactorWMS ?? 1
      return Math.round(length / divisor)
    }
    const widthWMS = downsampleDimension(factorWidth * width)
    const heightWMS = downsampleDimension(height)

    const velocityImage = await fetchWMSVelocityField(
      this.options.baseUrl,
      this.options.layer,
      {
        time: this.time,
        boundingBox,
        width: widthWMS,
        height: heightWMS,
        style: this.options.style,
        useDisplayUnits: this.options.useDisplayUnits,
        useLastValue: this.options.useLastValue,
        elevation: this.elevation ?? undefined,
        ensembleSelection: this.ensembleSelection ?? undefined
      },
      signal,
      this.options.transformRequest
    )
    if (signal.aborted) return
    this._visualiser?.setVelocityImage(velocityImage, doResetParticles)
    this._visualiser?.start()
    this.boundingBoxWMS = boundingBox
    this.invalidateScaling()
    map.triggerRepaint()
  }

  private findTimeIndex(time: Date): number {
    const timestamp = time.getTime()
    let closest = 0
    let minDiff = Infinity
    for (const [index, value] of this.timestamps.entries()) {
      const diff = Math.abs(timestamp - value)
      if (diff < minDiff) {
        closest = index
        minDiff = diff
      }
    }
    return closest
  }

  private static getVisualiserOptionsFromLayerOptions(
    options: WMSStreamlineLayerOptions
  ): StreamlineVisualiserOptions {
    return {
      style: options.streamlineStyle,
      particleSize: options.particleSize,
      speedFactor: options.speedFactor,
      fadeAmountPerSecond: options.fadeAmountPerSecond,
      maxDisplacement: options.maxDisplacement ?? 1,
      maxAge: options.maxAge ?? 1.0,
      maxDt: options.maxDt,
      trailResolutionScale: options.trailResolutionScale,
      growthRate: options.growthRate,
      speedExponent: options.speedExponent,
      particleColor: options.particleColor,
      spriteUrl: options.spriteUrl,
      trailParticleOptions: options.trailParticleOptions,
      particleOverlayOpacity: options.particleOverlayOpacity,
      inflowSeeding: options.inflowSeeding,
      boundaryOverlay: options.boundaryOverlay,
      adaptiveDensity: options.adaptiveDensity,
      densityHeatmap: options.densityHeatmap
    }
  }
}
