import { sameRegularGridGeometry } from './blended-shaders'
import { CurvilinearLookupBuilder } from './curvilinear-lookup'
import { isMultiGridField, VelocityFieldTextures, type StreamlineVelocityField } from './velocity-field'
import { blendCanvas, blendTransparentCanvas } from '../render/canvas-blend'
import { resizeTrailTexture, trailSize, validateMaxDisplacement, validateTrailScale } from '../render/fade'
import { clampFrameDt } from '../utils/frame-time'
import { type DensityGrid, bindDensity } from '../render/density'
import { createGeographicDensityGrid } from './density-area'
import { PERIMETER_BINS, PerimeterTree } from '../render/perimeter-tree'
import fadeVertexShaderSource from '../shaders/fade.vert.glsl'
import fadeFragmentShaderSource from '../shaders/fade.frag.glsl'
import fullscreenVertexShaderSource from '../shaders/geo_fullscreen.vert.glsl'
import compositeCachedFragmentShaderSource from '../shaders/geo_composite_cached.frag.glsl'

import { FadeRenderer, StreamlineStyle } from '../render'
import { ParticleBuffers } from '../render/propagator'
import type { Colormap } from '../utils/colormap'
import {
  createParticleTexture,
  particleTextureKey,
  SpriteTextureLoader,
  determineDoDrawSegments,
  determineDoRotateParticles,
  maxStepLength,
  parseCssColor
} from '../utils/particle-texture'
import { FragmentShader, VertexShader } from '../utils/shader'
import {
  ShaderProgram,
  bindTexture,
  bindUsedTexture,
  createAndFillStaticBuffer
} from '../utils/shader-program'
import { SpeedCurve } from '../utils/speedcurve'
import { createTexture } from '../utils/textures'
import type { StreamlineVisualiserOptions } from '../visualiser'
import {
  createDomainMeshData,
  mercatorBoundsOf,
  unionOfBounds,
  type MercatorBounds
} from './domain-mesh'
import { blendCoverageChanged, clampVelocityBlend } from '../utils/field-program'
import {
  ATTRIBUTE_LOCATIONS,
  GeographicProgramCache,
  type GeographicPrograms,
  type ProjectionShaderData,
  type ProjectionUniformData,
  setProjectionUniforms
} from './programs'
import {
  RegularVelocityChunk,
  resolveRegularPairTextures,
  resolveVelocityFieldMetadata,
  setVelocityGridUniforms,
  type VelocityFieldMetadata
} from './regular-velocity-chunk'
import { SpawnPyramid, setSpawnProjection } from './spawn-pyramid'

/**
 * Maps the screen to the sphere, for spawning particles.
 *
 * A grid of `width` × `height` cells over the viewport, row-major, four floats
 * per cell: the unit vector (x, y, z) of the location under the cell centre,
 * and the probability of accepting a spawn there: 0 where no particle may
 * spawn, and 1 / n where the location shows on screen in n world copies, so
 * that particles are spread evenly over the screen.
 */
export interface SpawnTable {
  width: number
  height: number
  data: Float32Array
}

/** Per-frame input of the geographic visualiser. */
export interface GeographicView {
  shaderData: ProjectionShaderData
  projectionData: ProjectionUniformData
  /** Metres per drawing-buffer pixel at the view centre. */
  metresPerPixel: number
  /** Replace the object (not its data) when the table changes. */
  spawnTable: SpawnTable
  /** Range of world copies to draw, as offsets in Web Mercator x. */
  worldCopies: [min: number, max: number]
  /** Whether the camera changed since the previous frame. */
  cameraChanged: boolean
}

/**
 * Animates particles on the sphere, projected by MapLibre.
 *
 * The counterpart of `StreamlineVisualiser` for geographic mode: particles are
 * stored as longitude and latitude, the velocity field covers its own domain
 * instead of the viewport, and every projection MapLibre supports (Mercator,
 * globe, and the transition between them) works through its `projectTile`.
 *
 * Drive it from a MapLibre custom layer, as `GeographicStreamlineLayer` does:
 * call {@link setView} and then {@link renderFrame} in every `render`.
 */
export class GeographicStreamlineVisualiser {
  private readonly MAX_NUM_SUBSTEPS = 32
  private readonly DEFAULT_GROWTH_RATE = 5
  private readonly NUM_SEGMENTS_COLORMAP = 64

  private readonly gl: WebGL2RenderingContext
  private width: number
  private height: number
  private _numParticles: number
  private density: DensityGrid | null = null
  private pendingDensity: DensityGrid | null = null
  private densityInit: Promise<void> | null = null
  private _options: StreamlineVisualiserOptions
  private isRendering = false
  private readonly sprites = new SpriteTextureLoader()
  private particleKey?: string
  private isDestroyed = false
  private isCameraMoving = false

  private readonly applyBlend: typeof blendCanvas
  private readonly onProgramsReady?: () => void
  private readonly programs: GeographicProgramCache
  private fadeRenderer: FadeRenderer | null = null
  private compositeCachedProgram: ShaderProgram | null = null
  private fullscreenVertexArray: WebGLVertexArrayObject | null = null
  private magnitudeFramebuffer: WebGLFramebuffer | null = null
  private magnitudeTexture: WebGLTexture | null = null
  private isMagnitudeCacheValid = false
  private cachedProjectionVariant: string | null = null
  private cachedWorldCopyMin = 0
  private cachedWorldCopyMax = 0
  private readonly cachedProjectionData = new Float64Array(41)

  private inputBuffers: ParticleBuffers | null = null
  private outputBuffers: ParticleBuffers | null = null
  private transformFeedback: WebGLTransformFeedback | null = null

  private meshBuffers: WebGLBuffer[] = []
  private meshVertexArray: WebGLVertexArrayObject | null = null
  private meshIndexCount = 0

  private trail = { width: 1, height: 1 }
  private trailTexture: WebGLTexture | null = null
  private particleTexture: WebGLTexture | null = null
  private spriteTexture: WebGLTexture | null = null
  private colormap: Colormap | null = null
  private particleColor: [number, number, number] = [0, 0, 0]
  private colormapTexture: WebGLTexture | null = null
  private speedCurve: SpeedCurve | null = null

  private field: StreamlineVelocityField | null = null
  private fieldTo: StreamlineVelocityField | null = null
  private _velocityBlend = 0
  private lastPerimeterBlend = 0
  private blendChangedSinceFrame = false
  private sameRegularGrid = false
  private fieldMeta: VelocityFieldMetadata | null = null
  private fieldMetaTo: VelocityFieldMetadata | null = null
  private meshBounds: MercatorBounds | null = null
  private fieldTextures: VelocityFieldTextures | null = null
  private velocityTexture: WebGLTexture | null = null
  private velocityTextureTo: WebGLTexture | null = null
  private ownsVelocityTexture = false
  private ownsVelocityTextureTo = false
  private dtMin = Infinity

  private view: GeographicView | null = null
  private spawnTable: SpawnTable | null = null
  private spawnTableTexture: WebGLTexture | null = null
  private spawnPyramid: SpawnPyramid | null = null
  private isSpawnPyramidStale = true
  private globeRefreshDeferred = false
  private perimeterTree: PerimeterTree | null = null
  private isInflowTreeStale = true
  private isViewportTreeStale = true
  private perimeterVariant: string | null = null
  private perimeterWorldCopyMin = 0
  private perimeterWorldCopyMax = 0
  private perimeterMetresPerPixel = 0
  private readonly perimeterProjectionData = new Float64Array(41)

  constructor(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    numParticles: number,
    options: StreamlineVisualiserOptions,
    onProgramsReady?: () => void,
    transparentCanvas = false
  ) {
    this.applyBlend = transparentCanvas ? blendTransparentCanvas : blendCanvas
    this.gl = gl
    this.width = width
    this.height = height
    this._numParticles = numParticles
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    this._options = { ...options }
    this.onProgramsReady = onProgramsReady
    this.programs = new GeographicProgramCache(
      gl,
      () => this.isDensityEnabled,
      onProgramsReady
    )
  }

  private get isDensityEnabled(): boolean {
    return Boolean(this._options.adaptiveDensity || this._options.densityHeatmap)
  }

  get options(): StreamlineVisualiserOptions {
    return { ...this._options }
  }

  get numParticles(): number {
    return this._numParticles
  }

  get isInitialised(): boolean {
    return this.fadeRenderer !== null
  }

  /** The velocity field, or null if none has been set. */
  get velocityField(): StreamlineVelocityField | null {
    return this.field
  }

  /** Current time-interpolation blend factor in `[0, 1]`. */
  get velocityBlend(): number {
    return this._velocityBlend
  }

  async initialise(colormap: Colormap): Promise<void> {
    const gl = this.gl
    const programFade = new ShaderProgram(
      gl,
      new VertexShader(gl, fadeVertexShaderSource),
      new FragmentShader(gl, fadeFragmentShaderSource)
    )
    const compositeCachedProgram = new ShaderProgram(
      gl,
      new VertexShader(gl, fullscreenVertexShaderSource),
      new FragmentShader(gl, compositeCachedFragmentShaderSource)
    )
    const density = this.isDensityEnabled ? createGeographicDensityGrid(gl) : null
    const spawnPyramid = new SpawnPyramid(gl)
    const perimeterTree = new PerimeterTree(gl, 2)
    const results = await Promise.allSettled([
      density ? density.initialise() : Promise.resolve(),
      programFade.link(),
      compositeCachedProgram.link(),
      spawnPyramid.initialise(),
      perimeterTree.initialise(),
      CurvilinearLookupBuilder.create(gl)
    ])
    const lookup = results[5]
    if (lookup.status === 'fulfilled') {
      this.fieldTextures = new VelocityFieldTextures(gl, lookup.value)
    }
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (rejected || this.isDestroyed) {
      this.fieldTextures?.destruct()
      this.fieldTextures = null
      density?.destruct()
      programFade.destruct()
      compositeCachedProgram.destruct()
      spawnPyramid.destruct()
      perimeterTree.destruct()
      if (this.isDestroyed) return
      throw rejected?.reason
    }
    this.density = density
    this.spawnPyramid = spawnPyramid
    this.perimeterTree = perimeterTree
    this.compositeCachedProgram = compositeCachedProgram
    this.fadeRenderer = new FadeRenderer(programFade)
    this.fadeRenderer.initialise()

    const fullscreenVertexArray = gl.createVertexArray()
    if (fullscreenVertexArray === null) {
      throw new Error('Failed to create fullscreen vertex array.')
    }
    this.fullscreenVertexArray = fullscreenVertexArray

    this.transformFeedback = gl.createTransformFeedback()
    this.resetParticleStorage()
    this.updateTrailTexture()
    this.setColorMap(colormap)
    this.particleTexture = createParticleTexture(gl, this._options)
    this.particleKey = particleTextureKey(this._options)
    this.particleColor = parseCssColor(this._options.particleColor ?? 'black')
    await this.sprites.update(this.gl, this._options, this.applySprite)
  }

  /**
   * Compiles the programs for a projection ahead of the first frame.
   *
   * Curvilinear, nested, and blended fields have programs of their own: set the
   * field(s) first to compile those.
   */
  async prepare(shaderData: ProjectionShaderData): Promise<void> {
    const { isMultiGrid, isBlended } = this.programs
    await Promise.all([
      this.programs.prepare(shaderData),
      isMultiGrid || isBlended
        ? this.prepareFieldVariant(isMultiGrid, isBlended)
        : undefined
    ])
  }

  /** Compiles the field-variant programs that do not depend on the projection. */
  private async prepareFieldVariant(
    isMultiGrid: boolean,
    isBlended: boolean
  ): Promise<void> {
    const { density, spawnPyramid } = this
    if (!spawnPyramid) return
    const wasReady =
      spawnPyramid.isReady(isMultiGrid, isBlended) &&
      density?.isReady(isMultiGrid, isBlended) !== false
    try {
      await Promise.all([
        spawnPyramid.prepareVariant(isMultiGrid, isBlended),
        density?.prepareVariant(isMultiGrid, isBlended)
      ])
    } catch (error) {
      console.error('Failed to compile shaders for velocity field variant:', error)
      throw error
    }
    if (!wasReady && !this.isDestroyed) this.onProgramsReady?.()
  }

  start(): void {
    if (!this.isInitialised) {
      throw new Error('Cannot start rendering for uninitialised visualiser.')
    }
    this.isRendering = true
  }

  stop(): void {
    this.isRendering = false
  }

  destruct(): void {
    const gl = this.gl
    this.isRendering = false
    this.isDestroyed = true
    this.sprites.cancel()
    this.isCameraMoving = false
    gl.useProgram(null)
    this.pendingDensity?.destruct()
    this.pendingDensity = null
    this.density?.destruct()
    this.density = null
    this.densityInit = null
    this.programs.destruct()
    this.fadeRenderer?.destruct()
    this.fadeRenderer = null
    this.compositeCachedProgram?.destruct()
    this.compositeCachedProgram = null
    this.releaseMagnitudeCache()
    gl.deleteVertexArray(this.fullscreenVertexArray)
    this.fullscreenVertexArray = null
    this.spawnPyramid?.destruct()
    this.spawnPyramid = null
    this.perimeterTree?.destruct()
    this.perimeterTree = null
    this.inputBuffers?.destroy()
    this.inputBuffers = null
    this.outputBuffers?.destroy()
    this.outputBuffers = null
    gl.deleteTransformFeedback(this.transformFeedback)
    this.transformFeedback = null
    for (const texture of [
      this.trailTexture,
      this.particleTexture,
      this.spriteTexture,
      this.colormapTexture,
      this.ownsVelocityTexture ? this.velocityTexture : null,
      this.ownsVelocityTextureTo &&
      this.velocityTextureTo !== this.velocityTexture
        ? this.velocityTextureTo
        : null,
      this.spawnTableTexture
    ]) {
      gl.deleteTexture(texture)
    }
    this.trailTexture = null
    this.particleTexture = null
    this.spriteTexture = null
    this.colormapTexture = null
    this.fieldTextures?.destruct()
    this.fieldTextures = null
    this.velocityTexture = null
    this.velocityTextureTo = null
    this.ownsVelocityTexture = false
    this.ownsVelocityTextureTo = false
    this.field = null
    this.fieldTo = null
    this._velocityBlend = 0
    this.fieldMeta = null
    this.fieldMetaTo = null
    this.meshBounds = null
    this.spawnTable = null
    this.spawnTableTexture = null
    this.isSpawnPyramidStale = true
    this.isInflowTreeStale = true
    this.isViewportTreeStale = true
    this.perimeterVariant = null
    this.deleteMesh()
  }

  setDimensions(width: number, height: number): void {
    if (this.width === width && this.height === height) {
      // Browser zoom can change only the device pixel ratio.
      if (this.isInitialised) this.updateTrailTexture()
      this.dtMin = this.computeMinimumTimeStep()
      return
    }
    this.width = width
    this.height = height
    if (this.isInitialised) {
      this.updateTrailTexture()
      this.releaseMagnitudeCache()
    }
    this.isInflowTreeStale = true
    this.isViewportTreeStale = true
    this.dtMin = this.computeMinimumTimeStep()
  }

  setNumParticles(numParticles: number): void {
    if (this._numParticles !== numParticles) {
      this.density?.reset()
      this.isViewportTreeStale = true
    }
    if (this._numParticles === numParticles) return
    this._numParticles = numParticles
    if (this.isInitialised) {
      this.resetParticleStorage()
      this.fadeRenderer?.clear()
    }
  }

  setColorMap(colormap: Colormap): void {
    this.colormap = colormap
    this.gl.deleteTexture(this.colormapTexture)
    this.colormapTexture = colormap.toTexture(
      this.gl,
      this.NUM_SEGMENTS_COLORMAP
    )
    this.invalidateMagnitudeCache()
    this.updateSpeedCurve()
  }

  /**
   * Sets the velocity field.
   *
   * A {@link RegularVelocityChunk} is uploaded once to an internal texture
   * owned by the visualiser. A {@link VelocityTextureField} binds the
   * caller-owned texture directly without taking ownership, so callers can
   * update it in place across views and time steps; call `setVelocityField`
   * again with `doResetParticles = false` after in-place texture updates to
   * invalidate cached GPU state (the stationary magnitude background, spawn
   * pyramid, and perimeter trees).
   *
   * @param field the new field (CPU chunk or caller-owned texture).
   * @param doResetParticles whether to restart all particles and clear their
   *   trails; when false, particles move on in the new field.
   */
  setVelocityField(
    field: StreamlineVelocityField,
    doResetParticles: boolean
  ): void {
    if (!this.isInitialised) {
      throw new Error('Cannot set velocity field for uninitialised visualiser.')
    }
    const textures = this.fieldTextures!
    const multi = isMultiGridField(field)
    const bounds = mercatorBoundsOf(field)
    let metadata: VelocityFieldMetadata
    if (multi) {
      textures.setField(field)
      metadata = createEnvelopeMetadata(bounds, field.maxVelocity())
    } else {
      metadata = resolveVelocityFieldMetadata(field)
    }

    const prevFrom = this.ownsVelocityTexture ? this.velocityTexture : null
    const prevTo =
      this.ownsVelocityTextureTo &&
      this.velocityTextureTo !== this.velocityTexture
        ? this.velocityTextureTo
        : null
    let texture: WebGLTexture
    if (multi) {
      texture = textures.firstTexture
    } else {
      texture = field instanceof RegularVelocityChunk
        ? field.createTexture(this.gl, prevFrom)
        : field.texture
    }
    if (prevFrom && prevFrom !== texture) this.gl.deleteTexture(prevFrom)
    if (prevTo && prevTo !== texture) this.gl.deleteTexture(prevTo)
    if (!multi) textures.clear()
    this.applyVelocityState({
      multi,
      blended: false,
      bounds,
      from: field,
      to: null,
      blend: 0,
      metaFrom: metadata,
      metaTo: null,
      texFrom: texture,
      texTo: null,
      ownsFrom: field instanceof RegularVelocityChunk,
      ownsTo: false,
      doResetParticles
    })
  }

  /**
   * Sets two velocity fields and a blend factor in `[0, 1]` for GPU time
   * interpolation.
   *
   * Already-uploaded GPU textures are reused when sliding across consecutive
   * forecast intervals (e.g. `[t0, t1]` to `[t1, t2]`). Call
   * {@link setVelocityBlend} to scrub between the two fields without uploading
   * textures or resetting particles.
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
    doResetParticles: boolean
  ): void {
    if (!this.isInitialised) {
      throw new Error('Cannot set velocity fields for uninitialised visualiser.')
    }
    const clamped = clampVelocityBlend(blend)
    const textures = this.fieldTextures!
    const multi = isMultiGridField(from) || isMultiGridField(to)
    const bounds = unionOfBounds(mercatorBoundsOf(from), mercatorBoundsOf(to))
    let metaFrom: VelocityFieldMetadata
    let metaTo: VelocityFieldMetadata | null = null
    let texFrom: WebGLTexture
    let texTo: WebGLTexture | null = null
    let ownsFrom = false
    let ownsTo = false

    const prevFrom = this.ownsVelocityTexture ? this.velocityTexture : null
    const prevTo =
      this.ownsVelocityTextureTo &&
      this.velocityTextureTo !== this.velocityTexture
        ? this.velocityTextureTo
        : null

    if (multi) {
      textures.setFields(from, to)
      metaFrom = createEnvelopeMetadata(
        bounds,
        maxVelocityPair(fieldMaxVelocity(from), fieldMaxVelocity(to))
      )
      texFrom = textures.firstTexture
      if (prevFrom) this.gl.deleteTexture(prevFrom)
      if (prevTo) this.gl.deleteTexture(prevTo)
    } else {
      metaFrom = resolveVelocityFieldMetadata(from)
      metaTo = resolveVelocityFieldMetadata(to)
      const resolved = resolveRegularPairTextures(this.gl, from, to, {
        field: this.field,
        fieldTo: this.fieldTo,
        texture: this.velocityTexture,
        textureTo: this.velocityTextureTo,
        owns: this.ownsVelocityTexture,
        ownsTo: this.ownsVelocityTextureTo
      })
      texFrom = resolved.texFrom
      texTo = resolved.texTo
      ownsFrom = resolved.ownsFrom
      ownsTo = resolved.ownsTo
      textures.clear()
    }

    this.applyVelocityState({
      multi,
      blended: true,
      bounds,
      from,
      to,
      blend: clamped,
      metaFrom,
      metaTo,
      texFrom,
      texTo,
      ownsFrom,
      ownsTo,
      doResetParticles
    })
  }

  private applyVelocityState(state: VelocityState): void {
    const {
      multi,
      blended,
      bounds,
      from,
      to,
      blend,
      metaFrom,
      metaTo,
      texFrom,
      texTo,
      ownsFrom,
      ownsTo,
      doResetParticles
    } = state
    const domainChanged =
      bounds.west !== this.meshBounds?.west ||
      bounds.east !== this.meshBounds?.east ||
      bounds.north !== this.meshBounds?.north ||
      bounds.south !== this.meshBounds?.south

    this.programs.isMultiGrid = multi
    this.programs.isBlended = blended
    if (multi || blended) this.prepareFieldVariant(multi, blended).catch(() => {})
    this.velocityTexture = texFrom
    this.velocityTextureTo = texTo
    this.ownsVelocityTexture = ownsFrom
    this.ownsVelocityTextureTo = ownsTo
    const prevField = this.field
    const prevFieldTo = this.fieldTo
    const prevBlend = this._velocityBlend
    const prevActive = prevFieldTo && prevBlend >= 0.5 ? prevFieldTo : prevField
    const nextActive = to && blend >= 0.5 ? to : from
    const sameInstantaneousField =
      prevActive !== null &&
      prevActive === nextActive &&
      ((prevBlend === 1 && blend === 0) || (prevBlend === 0 && blend === 1))

    this.field = from
    this.fieldTo = to
    this._velocityBlend = blend
    this.lastPerimeterBlend = blend
    this.blendChangedSinceFrame = false
    this.sameRegularGrid =
      !multi && metaTo !== null && sameRegularGridGeometry(metaFrom, metaTo)
    this.fieldMeta = metaFrom
    this.fieldMetaTo = metaTo
    if (!sameInstantaneousField) {
      this.density?.reset()
      this.isSpawnPyramidStale = true
      this.isInflowTreeStale = true
      this.isViewportTreeStale = true
      this.invalidateMagnitudeCache()
    }
    if (domainChanged) {
      this.createMesh(bounds)
      this.meshBounds = bounds
    }
    this.dtMin = this.computeMinimumTimeStep()

    if (doResetParticles) {
      this.resetParticleStorage()
      this.fadeRenderer?.clear()
    }
  }

  /**
   * Updates only the GPU time-interpolation blend factor (`[0, 1]`), without
   * uploading textures, rebuilding the domain mesh, or resetting particles.
   *
   * Has no effect when only a single velocity field is active.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityBlend(blend: number): void {
    const clamped = clampVelocityBlend(blend)
    if (!this.fieldTo || clamped === this._velocityBlend) return
    const prev = this._velocityBlend
    this._velocityBlend = clamped
    this.blendChangedSinceFrame = true
    this.invalidateMagnitudeCache()
    const coverageChanged = blendCoverageChanged(prev, clamped)
    if (coverageChanged || Math.abs(clamped - this.lastPerimeterBlend) >= 0.05) {
      this.isInflowTreeStale = true
      this.isViewportTreeStale = true
    }
    if (coverageChanged) {
      this.isSpawnPyramidStale = true
      this.density?.reset()
    }
  }

  async updateOptions(
    options: Partial<StreamlineVisualiserOptions>
  ): Promise<void> {
    const gl = this.gl
    const previous = this._options
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    this._options = { ...previous, ...options }
    this.invalidateRenderTargets(previous)
    const wasDensityActive = !!(
      previous.adaptiveDensity || previous.densityHeatmap
    )
    const isDensityActive = !!(
      this._options.adaptiveDensity || this._options.densityHeatmap
    )
    if (
      (!wasDensityActive && isDensityActive) ||
      this._options.maxAge !== previous.maxAge
    ) {
      this.density?.reset()
    }
    this.invalidateSeedingTrees(previous)

    if (this._options.maxAge !== previous.maxAge) {
      // Spread the particle ages over the new range.
      this.resetParticleStorage()
    }

    if (this.isInitialised && this.particleKey !== particleTextureKey(this._options)) {
      const texture = createParticleTexture(gl, this._options)
      gl.deleteTexture(this.particleTexture)
      this.particleTexture = texture
      this.particleKey = particleTextureKey(this._options)
    }
    if (previous.particleColor !== this._options.particleColor) {
      this.particleColor = parseCssColor(this._options.particleColor ?? 'black')
    }

    if (!hasMagnitudeBackground(this._options.style)) {
      this.releaseMagnitudeCache()
    }
    if (previous.speedFactor !== this._options.speedFactor ||
        previous.speedExponent !== this._options.speedExponent) {
      this.updateSpeedCurve()
    }
    // Also depends on the trail particle options, which callers may mutate.
    this.dtMin = this.computeMinimumTimeStep()

    if (this.isInitialised) {
      const pending = this.sprites.update(gl, this._options, this.applySprite)
      if (pending) await pending
    }

    if (isDensityActive && this.isInitialised) {
      await Promise.all([
        this.ensureDensity(),
        this.programs.ensureCount(this.view?.shaderData.variantName)
      ])
    }
  }

  private invalidateRenderTargets(previous: StreamlineVisualiserOptions): void {
    if (this.trailTexture) this.updateTrailTexture()
    if (previous.boundaryOverlay !== this._options.boundaryOverlay) {
      this.invalidateMagnitudeCache()
    }
  }

  private invalidateSeedingTrees(previous: StreamlineVisualiserOptions): void {
    if (this._options.inflowSeeding && !previous.inflowSeeding) {
      this.isInflowTreeStale = true
    }
    if (
      (this._options.viewportBuffer && !previous.viewportBuffer) ||
      this._options.adaptiveDensity !== previous.adaptiveDensity ||
      this._options.maxAge !== previous.maxAge
    ) {
      this.isViewportTreeStale = true
    }
  }

  private readonly applySprite = (texture: WebGLTexture | null): void => {
    this.gl.deleteTexture(this.spriteTexture)
    this.spriteTexture = texture
  }

  private async ensureDensity(): Promise<void> {
    if (this.density || this.isDestroyed) return
    if (!this.densityInit) {
      const density = createGeographicDensityGrid(this.gl)
      this.pendingDensity = density
      const pending = this.initialiseDensity(density).finally(() => {
        if (this.pendingDensity === density) this.pendingDensity = null
        if (this.densityInit === pending) this.densityInit = null
      })
      this.densityInit = pending
    }
    await this.densityInit
  }

  private async initialiseDensity(density: DensityGrid): Promise<void> {
    try {
      await density.initialise()
      while (!this.isDestroyed) {
        const { isMultiGrid, isBlended } = this.programs
        if (!isMultiGrid && !isBlended) break
        await density.prepareVariant(isMultiGrid, isBlended)
        if (
          this.programs.isMultiGrid === isMultiGrid &&
          this.programs.isBlended === isBlended
        ) {
          break
        }
      }
      if (this.pendingDensity === density) this.pendingDensity = null
      if (this.isDestroyed) {
        density.destruct()
        return
      }
      this.density = density
      this.onProgramsReady?.()
    } catch (error) {
      if (this.pendingDensity === density) this.pendingDensity = null
      density.destruct()
      if (this.isDestroyed) return
      throw error
    }
  }

  /** Sets the per-frame input; call it before every {@link renderFrame}. */
  setView(view: GeographicView): void {
    const globe = view.projectionData.projectionTransition > 0.999
    const wasGlobe = (this.view?.projectionData.projectionTransition ?? 0) > 0.999
    // Match the table's alternate-frame cadence during rotation. Flush a
    // deferred refresh immediately on settling or switching projection.
    if (globe !== wasGlobe || this.globeRefreshDeferred) {
      this.isSpawnPyramidStale = true
    }
    this.globeRefreshDeferred = globe && view.cameraChanged &&
      !this.isSpawnPyramidStale && view.spawnTable === this.spawnTable
    const viewChanged =
      view.cameraChanged ||
      view.spawnTable !== this.spawnTable ||
      this.perimeterVariant !== view.shaderData.variantName ||
      this.perimeterWorldCopyMin !== view.worldCopies[0] ||
      this.perimeterWorldCopyMax !== view.worldCopies[1] ||
      this.perimeterMetresPerPixel !== view.metresPerPixel ||
      !projectionDataMatches(this.perimeterProjectionData, view.projectionData)
    if (viewChanged) {
      this.isInflowTreeStale = true
      this.isViewportTreeStale = true
    }
    this.view = view
    this.isCameraMoving = view.cameraChanged
    if (view.cameraChanged) {
      this.invalidateMagnitudeCache()
      this.density?.reset()
    }
    if (view.spawnTable !== this.spawnTable) {
      this.uploadSpawnTable(view.spawnTable)
      this.density?.reset()
      this.isSpawnPyramidStale = true
    }
  }

  /**
   * Advances the particles by `dt` seconds and draws them into the currently
   * bound drawing buffer.
   *
   * Draws nothing until the programs for the view's projection and the kind of
   * field have linked.
   */
  renderFrame(dt: number): void {
    if (!this.isRendering || !this.view || !this.fieldMeta) return

    if (!this.fadeRenderer || !this.trailTexture) {
      throw new Error(
        'Visualiser was not initialised before attempting to render frame.'
      )
    }

    const programs = this.programs.get(this.view.shaderData)
    if (!programs) return
    if (
      !this.spawnPyramid?.isReady(
        this.programs.isMultiGrid,
        this.programs.isBlended
      )
    ) {
      return
    }

    const cameraMoving = this.isCameraMoving
    this.isCameraMoving = false

    this.prepareRenderState()
    this.fieldTextures?.prepare()
    this.updateSpawnData(programs)
    this.prepareParticles(dt)
    const clampedDt = clampFrameDt(dt, this._options.maxDt)
    this.renderTrails(programs, clampedDt)
    this.renderComposite(programs)
    this.updateDensity(programs, clampedDt, cameraMoving)
    this.restoreRenderState()
  }

  private prepareRenderState(): void {
    const gl = this.gl

    // MapLibre shares the context, so set everything the passes rely on.
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.depthMask(false)
    gl.colorMask(true, true, true, true)
  }

  private updateSpawnData(programs: NonNullable<ReturnType<typeof this.programs.get>>
): void {
    // Rebuild the GPU wet-mask importance pyramid and active perimeter trees
    // whenever inputs changed, before fadeRenderer binds the trail FBO.
    if (this.isSpawnPyramidStale) {
      this.updateSpawnPyramid()
    }

    this.updatePerimeterTree(programs)
  }

  private prepareParticles(dt: number): void {
    // Large time steps (e.g. when the window loses focus) would make all
    // particles die and be reborn together; spread their ages again.
    if (Number.isFinite(dt) && dt > 0.1 * this._options.maxAge) {
      this.resetAges()
    }

    // Trails are screen-space; they are in the wrong place once the camera
    // moves, so clear them. The particles themselves stay on the map.
    if (this.view?.cameraChanged) {
      this.fadeRenderer?.clear()
    }
  }

  private renderTrails(programs: NonNullable<ReturnType<typeof this.programs.get>>, dt: number): void {
    const gl = this.gl

    // Restore the viewport before fading, since updateSpawnPyramid()
    // ends at the 1×1 pyramid root.
    gl.viewport(0, 0, this.trail.width, this.trail.height)

    this.fadeRenderer!.render(this.computeFadeAmount(dt))

    const needSubstepping = dt > this.dtMin
    // Round up, so that steps stay within the maximum displacement; the
    // tolerance absorbs rounding errors.
    const numSubSteps = needSubstepping
      ? Math.min(Math.ceil(dt / this.dtMin - 1e-3), this.MAX_NUM_SUBSTEPS)
      : 1

    const dtSub = needSubstepping ? dt / numSubSteps : dt

    for (let i = 0; i < numSubSteps; i++) {
      this.propagate(programs, dtSub, i === 0)

      // The fade renderer left the trail framebuffer bound.
      this.drawParticles(programs, false, i === 0)
    }
  }

  private renderComposite(programs: NonNullable<ReturnType<typeof this.programs.get>>): void {
    const gl = this.gl

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.width, this.height)

    this.drawComposite(programs)

    if (this.spriteTexture) {
      this.drawParticles(programs, true)
    }
  }

  private updateDensity(
    programs: NonNullable<ReturnType<typeof this.programs.get>>,
    dt: number,
    cameraMoving: boolean
  ): void {
    const {
      view,
      fieldMeta,
      velocityTexture,
      spawnTableTexture,
      outputBuffers
    } = this

    if (
      !this.isDensityEnabled ||
      cameraMoving ||
      !this.density ||
      !view ||
      !fieldMeta ||
      !outputBuffers ||
      !velocityTexture ||
      !spawnTableTexture
    ) {
      return
    }

    const count = programs.getCount(this.onProgramsReady)
    if (!count) return

    const gl = this.gl

    const densityUpdated = this.density.update(
      dt,
      this.width,
      this.height,
      this._numParticles,
      outputBuffers.data,
      count,
      p => {
        setSpawnProjection(p, view.projectionData)
        bindTexture(p, 'u_spawn_table', 1, spawnTableTexture)
        this.bindVelocity(p, 0)

        gl.uniform2i(
          p.getUniformLocation('u_spawn_table_size'),
          view.spawnTable.width,
          view.spawnTable.height
        )
      },
      () => {
        setProjectionUniforms(count, view.projectionData)

        for (let i = view.worldCopies[0]; i <= view.worldCopies[1]; i++) {
          gl.uniform1f(count.getUniformLocation('u_world_offset'), i)

          gl.drawArrays(gl.POINTS, 0, this._numParticles)
        }
      },
      this.programs.isMultiGrid,
      this.programs.isBlended
    )

    if (
      densityUpdated &&
      this._options.adaptiveDensity &&
      this._options.viewportBuffer
    ) {
      this.isViewportTreeStale = true
    }

    if (this._options.densityHeatmap) {
      this.density.overlay(this.width, this.height)
    }
  }

  private restoreRenderState(): void {
    const gl = this.gl

    gl.bindVertexArray(null)
    gl.disable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
  }

  private refreshSpawnTrees(programs: GeographicPrograms): void {
    const gl = this.gl
    const needSpawnPyramid = this.isSpawnPyramidStale
    const needPerimeter =
      (this._options.inflowSeeding && this.isInflowTreeStale) ||
      (this._options.viewportBuffer && this.isViewportTreeStale)
    if (needSpawnPyramid || needPerimeter) {
      const previousFramebuffer = gl.getParameter(
        gl.FRAMEBUFFER_BINDING
      ) as WebGLFramebuffer | null
      const previousViewport = gl.getParameter(gl.VIEWPORT) as Int32Array
      if (needSpawnPyramid) this.updateSpawnPyramid()
      if (needPerimeter) this.updatePerimeterTree(programs)
      gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
      gl.viewport(
        previousViewport[0]!,
        previousViewport[1]!,
        previousViewport[2]!,
        previousViewport[3]!
      )
    }
  }

  private propagate(programs: GeographicPrograms, dt: number, firstStep = true): void {
    const gl = this.gl
    const program = programs.propagate
    const view = this.view
    const fieldMeta = this.fieldMeta
    const spawnPyramid = this.spawnPyramid
    const perimeterTree = this.perimeterTree
    if (
      !view ||
      !fieldMeta ||
      !spawnPyramid?.texture ||
      !perimeterTree?.texture ||
      !this.inputBuffers ||
      !this.outputBuffers ||
      !this.velocityTexture ||
      !this.spawnTableTexture ||
      !this.speedCurve
    ) {
      return
    }
    if (firstStep) this.refreshSpawnTrees(programs)
    program.use()

    // The output of the previous step becomes the input of this one; the
    // output buffers are then read by the particle renderer.
    this.swapBuffers()

    gl.bindVertexArray(this.inputBuffers.vertexArray)
    if (firstStep) {
      // Readback may have left a future feedback target bound as ARRAY_BUFFER.
      gl.bindBuffer(gl.ARRAY_BUFFER, null)
      bindTexture(program, 'u_spawn_table', 1, this.spawnTableTexture)
      gl.uniform1i(
        program.getUniformLocation('u_inflow_seeding'),
        this._options.inflowSeeding ? 1 : 0
      )
      gl.uniform1i(
        program.getUniformLocation('u_viewport_buffer'),
        this._options.viewportBuffer ? 1 : 0
      )
      gl.uniform1i(
        program.getUniformLocation('u_horizon_buffer'),
        this._options.horizonBuffer ? 1 : 0
      )
      setSpawnProjection(program, view.projectionData)
      bindTexture(program, 'u_spawn_pyramid', 2, spawnPyramid.texture)
      bindTexture(program, 'u_perimeter_tree', 4, perimeterTree.texture)
      bindDensity(
        program,
        this._options.adaptiveDensity ? this.density?.texture : undefined
      )
      this.bindVelocity(program, 0)
      setProjectionUniforms(program, view.projectionData)

      gl.uniform2i(
        program.getUniformLocation('u_spawn_table_size'),
        view.spawnTable.width,
        view.spawnTable.height
      )
      gl.uniform1i(
        program.getUniformLocation('u_spawn_pyramid_size'),
        spawnPyramid.size
      )
      gl.uniform1i(
        program.getUniformLocation('u_spawn_pyramid_levels'),
        spawnPyramid.levels
      )
      gl.uniform1f(
        program.getUniformLocation('u_speed_factor'),
        this.speedCurve.exponent === 0
          ? this.speedCurve.baseFactor
          : this.speedCurve.factor
      )
      gl.uniform1f(
        program.getUniformLocation('u_speed_exponent'),
        this.speedCurve.exponent
      )
      gl.uniform1f(
        program.getUniformLocation('u_metres_per_clip_unit'),
        view.metresPerPixel * 0.5 * this.height
      )
      gl.uniform1f(program.getUniformLocation('u_dt'), dt)
      gl.uniform1f(program.getUniformLocation('u_max_age'), this._options.maxAge)
      gl.uniform1i(
        program.getUniformLocation('u_world_copy_min'),
        view.worldCopies[0]
      )
      gl.uniform1i(
        program.getUniformLocation('u_world_copy_max'),
        view.worldCopies[1]
      )
    }
    gl.uniform1ui(
      program.getUniformLocation('u_seed'),
      Math.floor(Math.random() * 2 ** 32) // NOSONAR(S2245) - Non-cryptographic random used for visual effect
    )

    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, this.transformFeedback)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, this.outputBuffers.data)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, this.outputBuffers.age)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 2, this.outputBuffers.segment)
    gl.enable(gl.RASTERIZER_DISCARD)

    gl.beginTransformFeedback(gl.POINTS)
    gl.drawArrays(gl.POINTS, 0, this._numParticles)
    gl.endTransformFeedback()

    gl.disable(gl.RASTERIZER_DISCARD)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, null)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 2, null)
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null)
    gl.bindVertexArray(null)
  }

  private setParticleBlending(isSprite: boolean): void {
    const gl = this.gl
    gl.enable(gl.BLEND)
    if (isSprite) {
      gl.blendEquation(gl.FUNC_ADD)
      this.applyBlend(gl)
    } else {
      // Keep the maximum, so overlapping particles have the same colour.
      gl.blendEquation(gl.MAX)
    }
  }

  private drawParticles(programs: GeographicPrograms, isSprite: boolean, firstStep = true): void {
    const gl = this.gl
    const program = programs.render
    const view = this.view
    const texture = isSprite ? this.spriteTexture : this.particleTexture
    if (!view || !texture || !this.outputBuffers) {
      return
    }
    program.use()

    this.setParticleBlending(isSprite)
    const diameter = 0.5 * this._options.particleSize * (globalThis.devicePixelRatio ?? 1)
    const rotate = isSprite || determineDoRotateParticles(this._options)
    gl.bindVertexArray(this.outputBuffers.renderVertexArray)
    if (firstStep) {
      bindTexture(program, 'u_particle_texture', 5, texture)
      setProjectionUniforms(program, view.projectionData)

      // Quads are extruded in clip space, so a smaller trail texture keeps
      // the particles' size relative to the screen.
      gl.uniform1f(program.getUniformLocation('u_particle_size'), diameter)
      gl.uniform2f(
        program.getUniformLocation('u_viewport_size'),
        this.width,
        this.height
      )
      const metresPerPixel = program.findUniformLocation('u_metres_per_pixel')
      if (metresPerPixel) gl.uniform1f(metresPerPixel, view.metresPerPixel)
      gl.uniform1i(
        program.getUniformLocation('u_do_rotate_particles'),
        rotate ? 1 : 0
      )
      gl.uniform1i(
        program.getUniformLocation('u_draw_segments'),
        !isSprite && determineDoDrawSegments(this._options) ? 1 : 0
      )
      gl.uniform1f(program.getUniformLocation('u_max_age'), this._options.maxAge)
      gl.uniform1f(
        program.getUniformLocation('u_growth_rate'),
        this._options.growthRate ?? this.DEFAULT_GROWTH_RATE
      )
    }
    const worldOffset = program.getUniformLocation('u_world_offset')
    for (let copy = view.worldCopies[0]; copy <= view.worldCopies[1]; copy++) {
      gl.uniform1f(worldOffset, copy)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this._numParticles)
    }
  }

  private drawComposite(programs: GeographicPrograms): void {
    const view = this.view
    if (!view) return

    const blendChanged = this.blendChangedSinceFrame
    this.blendChangedSinceFrame = false

    if (view.cameraChanged || blendChanged) {
      this.invalidateMagnitudeCache()
      this.drawCompositeDirect(programs)
      return
    }

    if (hasMagnitudeBackground(this._options.style)) {
      if (!this.isMagnitudeCacheUpToDate(view)) {
        this.renderMagnitudeCache(programs)
      }
      if (this.isMagnitudeCacheValid) {
        this.drawCachedComposite()
      }
      return
    }

    this.drawCompositeDirect(programs)
  }

  private drawDomain(program: ShaderProgram, view: GeographicView): void {
    const gl = this.gl
    const flat = view.shaderData.variantName === 'mercator'
    gl.uniform1i(program.getUniformLocation('u_flat_mercator'), flat ? 1 : 0)
    const offset = flat ? this.meshIndexCount * Uint16Array.BYTES_PER_ELEMENT : 0
    const worldOffset = program.getUniformLocation('u_world_offset')
    for (let copy = view.worldCopies[0]; copy <= view.worldCopies[1]; copy++) {
      gl.uniform1f(worldOffset, copy)
      gl.drawElements(gl.TRIANGLES, flat ? 6 : this.meshIndexCount, gl.UNSIGNED_SHORT, offset)
    }
  }

  private drawCompositeDirect(programs: GeographicPrograms): void {
    const gl = this.gl
    const program = programs.final
    const view = this.view
    if (
      !view ||
      !this.fieldMeta ||
      !this.colormap ||
      !this.trailTexture ||
      !this.colormapTexture ||
      !this.velocityTexture ||
      !this.meshVertexArray
    ) {
      return
    }
    program.use()

    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    this.applyBlend(gl)

    gl.bindVertexArray(this.meshVertexArray)
    bindTexture(program, 'u_particle_texture', 0, this.trailTexture)
    gl.uniform2f(program.getUniformLocation('u_output_size'), this.width, this.height)
    bindTexture(program, 'u_colormap_texture', 1, this.colormapTexture)
    this.bindVelocity(program, 2)
    setProjectionUniforms(program, view.projectionData)

    gl.uniform1i(
      program.getUniformLocation('u_boundary_overlay'),
      this._options.boundaryOverlay ? 1 : 0
    )
    gl.uniform1i(program.getUniformLocation('u_style'), this._options.style)
    const opacity = program.findUniformLocation('u_particle_opacity')
    if (opacity) {
      gl.uniform1f(opacity, this._options.particleOverlayOpacity ?? 1.0)
    }
    const particleColor = program.findUniformLocation('u_particle_color')
    if (particleColor) gl.uniform3f(particleColor, ...this.particleColor)
    gl.uniform1f(
      program.getUniformLocation('u_colormap_start'),
      this.colormap.start
    )
    gl.uniform1f(
      program.getUniformLocation('u_colormap_end'),
      this.colormap.end
    )

    this.drawDomain(program, view)
  }

  private renderMagnitudeCache(programs: GeographicPrograms): void {
    const gl = this.gl
    const view = this.view
    if (
      !view ||
      !this.fieldMeta ||
      !this.colormap ||
      !this.colormapTexture ||
      !this.velocityTexture ||
      !this.meshVertexArray
    ) {
      return
    }

    const previousFramebuffer = gl.getParameter(
      gl.FRAMEBUFFER_BINDING
    ) as WebGLFramebuffer | null
    if (!this.ensureMagnitudeCache(previousFramebuffer)) {
      return
    }
    const program = programs.magnitude
    program.use()

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.magnitudeFramebuffer)
    gl.viewport(0, 0, this.width, this.height)
    gl.disable(gl.BLEND)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.CULL_FACE)
    gl.disable(gl.SCISSOR_TEST)
    gl.colorMask(true, true, true, true)
    gl.clearColor(0.0, 0.0, 0.0, 0.0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    gl.bindVertexArray(this.meshVertexArray)
    bindTexture(program, 'u_colormap_texture', 0, this.colormapTexture)
    this.bindVelocity(program, 1)
    setProjectionUniforms(program, view.projectionData)

    gl.uniform1i(
      program.getUniformLocation('u_boundary_overlay'),
      this._options.boundaryOverlay ? 1 : 0
    )
    gl.uniform1f(
      program.getUniformLocation('u_colormap_start'),
      this.colormap.start
    )
    gl.uniform1f(
      program.getUniformLocation('u_colormap_end'),
      this.colormap.end
    )

    this.drawDomain(program, view)

    gl.bindVertexArray(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
    gl.viewport(0, 0, this.width, this.height)

    this.isMagnitudeCacheValid = true
    this.cachedProjectionVariant = view.shaderData.variantName
    this.cachedWorldCopyMin = view.worldCopies[0]
    this.cachedWorldCopyMax = view.worldCopies[1]
    copyProjectionData(this.cachedProjectionData, view.projectionData)
  }

  private drawCachedComposite(): void {
    const gl = this.gl
    const program = this.compositeCachedProgram
    if (
      !program ||
      !this.magnitudeTexture ||
      !this.trailTexture ||
      !this.fullscreenVertexArray
    ) {
      return
    }
    program.use()

    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    this.applyBlend(gl)

    gl.bindVertexArray(this.fullscreenVertexArray)
    bindTexture(program, 'u_magnitude_texture', 0, this.magnitudeTexture)
    bindTexture(program, 'u_particle_texture', 1, this.trailTexture)
    gl.uniform2f(program.getUniformLocation('u_output_size'), this.width, this.height)

    gl.uniform1i(program.getUniformLocation('u_style'), this._options.style)
    const opacity = program.findUniformLocation('u_particle_opacity')
    if (opacity) {
      gl.uniform1f(opacity, this._options.particleOverlayOpacity ?? 1.0)
    }
    const particleColor = program.findUniformLocation('u_particle_color')
    if (particleColor) gl.uniform3f(particleColor, ...this.particleColor)

    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, null)
    gl.bindVertexArray(null)
  }

  private isMagnitudeCacheUpToDate(view: GeographicView): boolean {
    return (
      this.isMagnitudeCacheValid &&
      this.magnitudeTexture !== null &&
      this.cachedProjectionVariant === view.shaderData.variantName &&
      this.cachedWorldCopyMin === view.worldCopies[0] &&
      this.cachedWorldCopyMax === view.worldCopies[1] &&
      projectionDataMatches(this.cachedProjectionData, view.projectionData)
    )
  }

  private ensureMagnitudeCache(
    previousFramebuffer: WebGLFramebuffer | null
  ): boolean {
    if (this.width <= 0 || this.height <= 0) return false
    if (this.magnitudeTexture && this.magnitudeFramebuffer) return true

    const gl = this.gl
    const texture = createTexture(gl, gl.NEAREST, null, this.width, this.height)
    const framebuffer = gl.createFramebuffer()
    if (framebuffer === null) {
      gl.deleteTexture(texture)
      throw new Error('Failed to create magnitude cache framebuffer.')
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0
    )
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
    gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer)
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(framebuffer)
      gl.deleteTexture(texture)
      throw new Error('Magnitude cache framebuffer is not complete.')
    }
    this.magnitudeTexture = texture
    this.magnitudeFramebuffer = framebuffer
    return true
  }

  private invalidateMagnitudeCache(): void {
    this.isMagnitudeCacheValid = false
    this.cachedProjectionVariant = null
  }

  private releaseMagnitudeCache(): void {
    this.gl.deleteFramebuffer(this.magnitudeFramebuffer)
    this.gl.deleteTexture(this.magnitudeTexture)
    this.magnitudeFramebuffer = null
    this.magnitudeTexture = null
    this.invalidateMagnitudeCache()
  }

  private updateSpeedCurve(): void {
    if (!this.colormap) return
    this.speedCurve = SpeedCurve.fromExponentFactorAndSpeed(
      this._options.speedExponent ?? 1.0,
      this._options.speedFactor,
      this.colormap.end
    )
    this.isInflowTreeStale = true
    this.isViewportTreeStale = true
    this.dtMin = this.computeMinimumTimeStep()
  }

  private computeMinimumTimeStep(): number {
    if (!this.fieldMeta || !this.speedCurve) return Infinity
    const fallback: [number, number] = this.colormap
      ? [this.colormap.end, 0]
      : [0, 0]
    const [maxUFrom, maxVFrom] = this.fieldMeta.maxVelocity ?? fallback
    let maxSpeed = Math.hypot(maxUFrom, maxVFrom)
    if (this.fieldMetaTo) {
      const [maxUTo, maxVTo] = this.fieldMetaTo.maxVelocity ?? fallback
      maxSpeed = Math.max(maxSpeed, Math.hypot(maxUTo, maxVTo))
    }
    return this.speedCurve.minimumTimeStep(
      maxSpeed,
      this.height,
      maxStepLength(this._options)
    )
  }

  private computeFadeAmount(dt: number): number {
    const fadeAmount = this._options.fadeAmountPerSecond * dt
    // The alpha channel has 8 bits, so amounts below 1/255 cannot be
    // represented; fade by 1/255 with a probability proportional to the
    // desired amount instead.
    const fadeAmountMin = 1 / 255
    if (fadeAmount >= fadeAmountMin) return fadeAmount
    const fadeProbability = fadeAmount / fadeAmountMin
    return Math.random() < fadeProbability ? fadeAmountMin : 0 // NOSONAR(S2245) - Non-cryptographic random used for visual effect
  }

  private resetParticleStorage(): void {
    const gl = this.gl
    this.inputBuffers?.destroy()
    this.outputBuffers?.destroy()
    const { a_particle_data, a_particle_age } = ATTRIBUTE_LOCATIONS.propagate
    this.inputBuffers = new ParticleBuffers(gl, this._numParticles, a_particle_data, a_particle_age)
    this.outputBuffers = new ParticleBuffers(gl, this._numParticles, a_particle_data, a_particle_age)

    // All particles start dormant (zero velocity), so the first propagation
    // step spawns them on screen, with random ages.
    const data = new Float32Array(4 * this._numParticles)
    this.outputBuffers.initialise(data, this.randomAges())
  }

  private resetAges(): void {
    // The output buffers are the input of the next step.
    this.outputBuffers?.resetAges(this.randomAges())
  }

  private randomAges(): Float32Array {
    const ages = new Float32Array(this._numParticles)
    for (let i = 0; i < ages.length; i++) {
      ages[i] = Math.random() * this._options.maxAge // NOSONAR(S2245) - Non-cryptographic random used for visual effect
    }
    return ages
  }

  private swapBuffers(): void {
    const input = this.inputBuffers
    this.inputBuffers = this.outputBuffers
    this.outputBuffers = input
  }

  private updateTrailTexture(): void {
    const trail = trailSize(this.width, this.height, this._options)
    const texture = resizeTrailTexture(this.gl, this.trailTexture, this.trail, trail)
    if (texture === this.trailTexture) return
    this.trail = trail
    this.trailTexture = texture
    this.fadeRenderer?.setTrailTexture(texture)
  }

  private uploadSpawnTable(table: SpawnTable): void {
    const gl = this.gl
    if (table.data.length !== 4 * table.width * table.height) {
      throw new Error('Spawn table data does not match its size.')
    }
    if (table.width < 1 || table.height < 1) {
      throw new Error('Spawn table must have at least one cell.')
    }
    const sizeChanged =
      this.spawnTable?.width !== table.width ||
      this.spawnTable?.height !== table.height
    if (sizeChanged || !this.spawnTableTexture) {
      gl.deleteTexture(this.spawnTableTexture)
      this.spawnTableTexture = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, this.spawnTableTexture)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, table.width, table.height)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    } else {
      gl.bindTexture(gl.TEXTURE_2D, this.spawnTableTexture)
    }
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      table.width,
      table.height,
      gl.RGBA,
      gl.FLOAT,
      table.data
    )
    gl.bindTexture(gl.TEXTURE_2D, null)
    this.spawnTable = table
  }

  private bindVelocity(program: ShaderProgram, regularUnit: number): void {
    const fieldMeta = this.fieldMeta
    if (!fieldMeta) return
    fieldMeta.setUniforms(program, 'u_velocity_grid')
    // Units 0–5 are reserved for regular fields, spawn/perimeter integer
    // textures (units 2 and 4), and render passes (including particle texture
    // on unit 5 across substeps). Secondary/multi-grid textures start at unit
    // 6 (using at most 8 units: 6–13), well within the WebGL2 16-unit minimum.
    if (this.programs.isMultiGrid) {
      this.fieldTextures!.bind(program, 6, this._velocityBlend)
      return
    }
    if (this.velocityTexture) {
      bindUsedTexture(program, 'u_velocity_values', regularUnit, this.velocityTexture)
    }
    if (this.programs.isBlended && this.fieldMetaTo && this.velocityTextureTo) {
      bindUsedTexture(
        program,
        'u_velocity_values_to',
        6,
        this.velocityTextureTo
      )
      this.fieldMetaTo.setUniforms(program, 'u_velocity_grid_to')
      const blendLoc = program.findUniformLocation('u_velocity_blend')
      if (blendLoc) this.gl.uniform1f(blendLoc, this._velocityBlend)
      const sameLoc = program.findUniformLocation('u_same_velocity_grid')
      if (sameLoc) this.gl.uniform1i(sameLoc, this.sameRegularGrid ? 1 : 0)
    }
  }

  private updateSpawnPyramid(): void {
    if (
      !this.spawnPyramid ||
      !this.velocityTexture ||
      !this.fieldMeta ||
      !this.spawnTableTexture ||
      !this.view ||
      !this.spawnTable
    ) {
      return
    }
    this.spawnPyramid.update(
      program => this.bindVelocity(program, 0),
      this.spawnTableTexture,
      this.spawnTable.width,
      this.spawnTable.height,
      this.view.projectionData,
      this.programs.isMultiGrid,
      this.programs.isBlended
    )
    this.isSpawnPyramidStale = false
  }

  private updatePerimeterTree(programs: GeographicPrograms): void {
    const needInflow =
      Boolean(this._options.inflowSeeding) && this.isInflowTreeStale
    const needViewport =
      Boolean(this._options.viewportBuffer) && this.isViewportTreeStale
    if (!needInflow && !needViewport) return

    const perimeterTree = this.perimeterTree
    const velocityTexture = this.velocityTexture
    const fieldMeta = this.fieldMeta
    const spawnTableTexture = this.spawnTableTexture
    const view = this.view
    const spawnTable = this.spawnTable
    const speedCurve = this.speedCurve
    if (
      !perimeterTree ||
      !velocityTexture ||
      !fieldMeta ||
      !spawnTableTexture ||
      !view ||
      !spawnTable ||
      !speedCurve ||
      this.width <= 0 ||
      this.height <= 0
    ) {
      return
    }

    const gl = this.gl
    const program = programs.perimeter
    const speedFactor =
      speedCurve.exponent === 0 ? speedCurve.baseFactor : speedCurve.factor
    const metresPerClipUnit = view.metresPerPixel * 0.5 * this.height

    const drawRow = (mode: 0 | 1) => {
      perimeterTree.updateRow(mode, () => {
        program.use()
        bindTexture(program, 'u_spawn_table', 1, spawnTableTexture)
        bindDensity(
          program,
          mode === 1 && this._options.adaptiveDensity
            ? this.density?.texture
            : undefined
        )
        this.bindVelocity(program, 0)
        setSpawnProjection(program, view.projectionData)
        setProjectionUniforms(program, view.projectionData)
        gl.uniform2i(
          program.getUniformLocation('u_spawn_table_size'),
          spawnTable.width,
          spawnTable.height
        )
        gl.uniform1f(program.getUniformLocation('u_speed_factor'), speedFactor)
        gl.uniform1f(
          program.getUniformLocation('u_speed_exponent'),
          speedCurve.exponent
        )
        gl.uniform1f(
          program.getUniformLocation('u_metres_per_clip_unit'),
          metresPerClipUnit
        )
        gl.uniform1f(
          program.getUniformLocation('u_max_age'),
          this._options.maxAge
        )
        gl.uniform1i(
          program.getUniformLocation('u_world_copy_min'),
          view.worldCopies[0]
        )
        gl.uniform1i(
          program.getUniformLocation('u_world_copy_max'),
          view.worldCopies[1]
        )
        gl.uniform1i(program.getUniformLocation('u_perimeter_mode'), mode)
        gl.drawArrays(gl.POINTS, 0, PERIMETER_BINS)
      })
    }

    if (needInflow) {
      drawRow(0)
      this.isInflowTreeStale = false
    }
    if (needViewport) {
      drawRow(1)
      gl.activeTexture(gl.TEXTURE3)
      gl.bindTexture(gl.TEXTURE_2D, null)
      this.isViewportTreeStale = false
    }

    this.lastPerimeterBlend = this._velocityBlend
    this.perimeterVariant = view.shaderData.variantName
    this.perimeterWorldCopyMin = view.worldCopies[0]
    this.perimeterWorldCopyMax = view.worldCopies[1]
    this.perimeterMetresPerPixel = view.metresPerPixel
    copyProjectionData(this.perimeterProjectionData, view.projectionData)
  }

  private createMesh(bounds: MercatorBounds): void {
    const gl = this.gl
    this.deleteMesh()
    const { vertices, indices } = createDomainMeshData(bounds, true)

    const vertexArray = gl.createVertexArray()
    gl.bindVertexArray(vertexArray)
    const vertexBuffer = createAndFillStaticBuffer(gl, vertices)
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer)
    const location = ATTRIBUTE_LOCATIONS.final.a_mercator
    gl.enableVertexAttribArray(location)
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0)
    const indexBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null)

    this.meshBuffers = [vertexBuffer, indexBuffer]
    this.meshVertexArray = vertexArray
    this.meshIndexCount = indices.length - 6
  }

  private deleteMesh(): void {
    this.meshBuffers.forEach(buffer => this.gl.deleteBuffer(buffer))
    this.gl.deleteVertexArray(this.meshVertexArray)
    this.meshBuffers = []
    this.meshVertexArray = null
    this.meshIndexCount = 0
    this.meshBounds = null
  }
}

interface VelocityState {
  multi: boolean
  blended: boolean
  bounds: MercatorBounds
  from: StreamlineVelocityField
  to: StreamlineVelocityField | null
  blend: number
  metaFrom: VelocityFieldMetadata
  metaTo: VelocityFieldMetadata | null
  texFrom: WebGLTexture
  texTo: WebGLTexture | null
  ownsFrom: boolean
  ownsTo: boolean
  doResetParticles: boolean
}

function hasMagnitudeBackground(style: StreamlineStyle): boolean {
  return (
    style === StreamlineStyle.LightParticlesOnMagnitude ||
    style === StreamlineStyle.DarkParticlesOnMagnitude ||
    style === StreamlineStyle.ColoredParticles
  )
}

function createEnvelopeMetadata(
  bounds: MercatorBounds,
  maxVelocity: [number, number] | null
): VelocityFieldMetadata {
  const world = 2 * Math.PI * 6378137
  const dx = (bounds.east - bounds.west) * world
  const dy = (bounds.north - bounds.south) * world
  const grid = {
    crs: 'EPSG:3857' as const,
    nx: 1,
    ny: 1,
    dx,
    dy,
    x0: (bounds.west - 0.5) * world + dx / 2,
    y0: (0.5 - bounds.north) * world + dy / 2
  }
  const wraps = dx >= world * (1 - 1e-6)
  return {
    grid,
    wraps,
    maxVelocity,
    setUniforms(program, name) {
      setVelocityGridUniforms(program, name, grid, wraps, { type: 'float' })
    }
  }
}

function fieldMaxVelocity(
  field: StreamlineVelocityField
): [number, number] | null {
  if ('maxVelocity' in field && typeof field.maxVelocity === 'function') {
    return field.maxVelocity()
  }
  return resolveVelocityFieldMetadata(
    field as Parameters<typeof resolveVelocityFieldMetadata>[0]
  ).maxVelocity
}

function maxVelocityPair(
  a: [number, number] | null,
  b: [number, number] | null
): [number, number] | null {
  if (!a || !b) return a ?? b
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1])]
}

function copyProjectionData(
  target: Float64Array,
  data: ProjectionUniformData
): void {
  target.set(data.mainMatrix, 0)
  target.set(data.fallbackMatrix, 16)
  target.set(data.tileMercatorCoords, 32)
  target.set(data.clippingPlane, 36)
  target[40] = data.projectionTransition
}

function projectionDataMatches(
  snapshot: Float64Array,
  data: ProjectionUniformData
): boolean {
  if (snapshot[40] !== data.projectionTransition) return false
  for (let i = 0; i < 16; i++) {
    if (snapshot[i] !== data.mainMatrix[i]) return false
    if (snapshot[16 + i] !== data.fallbackMatrix[i]) return false
  }
  for (let i = 0; i < 4; i++) {
    if (snapshot[32 + i] !== data.tileMercatorCoords[i]) return false
    if (snapshot[36 + i] !== data.clippingPlane[i]) return false
  }
  return true
}
