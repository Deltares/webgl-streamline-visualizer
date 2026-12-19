import { clampFrameDt } from '../utils/frame-time'
import { DensityGrid, bindDensity } from '../render/density'
import { PERIMETER_BINS, PerimeterTree } from '../render/perimeter-tree'
import fadeVertexShaderSource from '../shaders/fade.vert.glsl'
import fadeFragmentShaderSource from '../shaders/fade.frag.glsl'
import fullscreenVertexShaderSource from '../shaders/geo_fullscreen.vert.glsl'
import compositeCachedFragmentShaderSource from '../shaders/geo_composite_cached.frag.glsl'

import { FadeRenderer, StreamlineStyle } from '../render'
import { bindParticleTextures, uploadParticleBuffers } from '../render/particles'
import { ParticleBuffers } from '../render/propagator'
import type { Colormap } from '../utils/colormap'
import {
  createParticleTexture,
  particleTextureKey,
  SpriteTextureLoader,
  determineDoRotateParticles,
  TrailParticleShape,
  parseCssColor
} from '../utils/particle-texture'
import { FragmentShader, VertexShader } from '../utils/shader'
import {
  ShaderProgram,
  bindTexture,
  createAndFillStaticBuffer
} from '../utils/shader-program'
import { SpeedCurve } from '../utils/speedcurve'
import { createTexture } from '../utils/textures'
import type { StreamlineVisualiserOptions } from '../visualiser'
import {
  createDomainMeshData,
  mercatorBoundsOf,
  type MercatorBounds
} from './domain-mesh'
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
  resolveVelocityFieldMetadata,
  type GeographicVelocityField,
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
  private particleDataTexture: WebGLTexture | null = null
  private particleAgeTexture: WebGLTexture | null = null

  private quadBuffers: WebGLBuffer[] = []
  private quadVertexArray: WebGLVertexArrayObject | null = null
  private meshBuffers: WebGLBuffer[] = []
  private meshVertexArray: WebGLVertexArrayObject | null = null
  private meshIndexCount = 0
  private readonly maxPointSize: number

  private trailTexture: WebGLTexture | null = null
  private particleTexture: WebGLTexture | null = null
  private spriteTexture: WebGLTexture | null = null
  private colormap: Colormap | null = null
  private particleColor: [number, number, number] = [0, 0, 0]
  private colormapTexture: WebGLTexture | null = null
  private speedCurve: SpeedCurve | null = null

  private field: GeographicVelocityField | null = null
  private fieldMeta: VelocityFieldMetadata | null = null
  private meshBounds: MercatorBounds | null = null
  private velocityTexture: WebGLTexture | null = null
  private ownsVelocityTexture = false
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
    onProgramsReady?: () => void
  ) {
    this.gl = gl
    this.maxPointSize = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1]
    this.width = width
    this.height = height
    this._numParticles = numParticles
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
  get velocityField(): GeographicVelocityField | null {
    return this.field
  }

  private get widthParticleDataTexture(): number {
    return Math.ceil(Math.sqrt(this._numParticles))
  }

  private get numParticlesAllocate(): number {
    return this.widthParticleDataTexture ** 2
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
    const density = this.isDensityEnabled ? new DensityGrid(gl, true) : null
    const spawnPyramid = new SpawnPyramid(gl)
    const perimeterTree = new PerimeterTree(gl, 2)
    const results = await Promise.allSettled([
      density ? density.initialise() : Promise.resolve(),
      programFade.link(),
      compositeCachedProgram.link(),
      spawnPyramid.initialise(),
      perimeterTree.initialise()
    ])
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (rejected) {
      density?.destruct()
      programFade.destruct()
      compositeCachedProgram.destruct()
      spawnPyramid.destruct()
      perimeterTree.destruct()
      throw rejected.reason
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
    this.createQuad()
    this.resetParticleStorage()
    this.resetTrailTexture()
    this.setColorMap(colormap)
    this.particleTexture = createParticleTexture(gl, this._options)
    this.particleKey = particleTextureKey(this._options)
    this.particleColor = parseCssColor(this._options.particleColor ?? 'black')
    await this.sprites.update(this.gl, this._options, this.applySprite)
  }

  /** Compiles the programs for a projection ahead of the first frame. */
  async prepare(shaderData: ProjectionShaderData): Promise<void> {
    await this.programs.prepare(shaderData)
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
      this.particleDataTexture,
      this.particleAgeTexture,
      this.trailTexture,
      this.particleTexture,
      this.spriteTexture,
      this.colormapTexture,
      this.ownsVelocityTexture ? this.velocityTexture : null,
      this.spawnTableTexture
    ]) {
      gl.deleteTexture(texture)
    }
    this.particleDataTexture = null
    this.particleAgeTexture = null
    this.trailTexture = null
    this.particleTexture = null
    this.spriteTexture = null
    this.colormapTexture = null
    this.velocityTexture = null
    this.ownsVelocityTexture = false
    this.field = null
    this.fieldMeta = null
    this.meshBounds = null
    this.spawnTable = null
    this.spawnTableTexture = null
    this.isSpawnPyramidStale = true
    this.isInflowTreeStale = true
    this.isViewportTreeStale = true
    this.perimeterVariant = null
    this.deleteQuad()
    this.deleteMesh()
  }

  setDimensions(width: number, height: number): void {
    if (this.width === width && this.height === height) return
    this.width = width
    this.height = height
    if (this.isInitialised) {
      this.resetTrailTexture()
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
    field: GeographicVelocityField,
    doResetParticles: boolean
  ): void {
    if (!this.isInitialised) {
      throw new Error('Cannot set velocity field for uninitialised visualiser.')
    }
    const metadata = resolveVelocityFieldMetadata(field)
    const bounds = mercatorBoundsOf(metadata)
    const domainChanged =
      bounds.west !== this.meshBounds?.west ||
      bounds.east !== this.meshBounds?.east ||
      bounds.north !== this.meshBounds?.north ||
      bounds.south !== this.meshBounds?.south

    const previous = this.ownsVelocityTexture ? this.velocityTexture : null
    const texture = field instanceof RegularVelocityChunk
      ? field.createTexture(this.gl, previous)
      : field.texture
    if (previous && previous !== texture) this.gl.deleteTexture(previous)
    this.velocityTexture = texture
    this.ownsVelocityTexture = field instanceof RegularVelocityChunk
    this.field = field
    this.fieldMeta = metadata
    this.density?.reset()
    this.isSpawnPyramidStale = true
    this.isInflowTreeStale = true
    this.isViewportTreeStale = true
    this.invalidateMagnitudeCache()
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

  async updateOptions(
    options: Partial<StreamlineVisualiserOptions>
  ): Promise<void> {
    const gl = this.gl
    const previous = this._options
    this._options = { ...this._options, ...options }
    if (previous.boundaryOverlay !== this._options.boundaryOverlay) {
      this.invalidateMagnitudeCache()
    }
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
    } else if (previous.maxDisplacement !== this._options.maxDisplacement) {
      this.dtMin = this.computeMinimumTimeStep()
    }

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
      const density = new DensityGrid(this.gl, true)
      this.pendingDensity = density
      const pending = density
        .initialise()
        .then(() => {
          if (this.pendingDensity === density) this.pendingDensity = null
          if (this.isDestroyed) {
            density.destruct()
            return
          }
          this.density = density
          this.onProgramsReady?.()
        })
        .catch(error => {
          if (this.pendingDensity === density) this.pendingDensity = null
          density.destruct()
          if (this.isDestroyed) return
          throw error
        })
        .finally(() => {
          if (this.pendingDensity === density) this.pendingDensity = null
          if (this.densityInit === pending) this.densityInit = null
        })
      this.densityInit = pending
    }
    await this.densityInit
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
   * Draws nothing until the programs for the view's projection have linked.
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

    const cameraMoving = this.isCameraMoving
    this.isCameraMoving = false

    this.prepareRenderState()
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
    gl.viewport(0, 0, this.width, this.height)

    this.fadeRenderer!.render(this.computeFadeAmount(dt))

    const needSubstepping = dt > this.dtMin
    const numSubSteps = needSubstepping
      ? Math.min(Math.floor(dt / this.dtMin), this.MAX_NUM_SUBSTEPS)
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
      this.drawParticles(programs, true, true, !!this.particleTexture)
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
        bindTexture(p, 'u_velocity_values', 0, velocityTexture)
        bindTexture(p, 'u_spawn_table', 1, spawnTableTexture)
        fieldMeta.setUniforms(p, 'u_velocity_grid')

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
      }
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
      bindTexture(program, 'u_velocity_values', 0, this.velocityTexture)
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
      fieldMeta.setUniforms(program, 'u_velocity_grid')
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
    gl.enable(gl.RASTERIZER_DISCARD)

    gl.beginTransformFeedback(gl.POINTS)
    gl.drawArrays(gl.POINTS, 0, this._numParticles)
    gl.endTransformFeedback()

    gl.disable(gl.RASTERIZER_DISCARD)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null)
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 1, null)
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null)
    gl.bindVertexArray(null)
  }

  private setParticleBlending(isSprite: boolean): void {
    const gl = this.gl
    gl.enable(gl.BLEND)
    if (isSprite) {
      gl.blendEquation(gl.FUNC_ADD)
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    } else {
      // Add the particles to the trails; alpha keeps the maximum.
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX)
      gl.blendFunc(gl.ONE, gl.ONE)
    }
  }

  private canDrawPoints(rotate: boolean, diameter: number): boolean {
    return (
      !rotate &&
      diameter <= this.maxPointSize &&
      this._options.trailParticleOptions?.shape !== TrailParticleShape.Rectangle
    )
  }

  private drawParticles(programs: GeographicPrograms, isSprite: boolean, firstStep = true, reuseTextures = false): void {
    const gl = this.gl
    const program = programs.render
    const view = this.view
    const texture = isSprite ? this.spriteTexture : this.particleTexture
    if (
      !view ||
      !texture ||
      !this.outputBuffers ||
      !this.particleDataTexture ||
      !this.particleAgeTexture
    ) {
      return
    }
    program.use()

    this.setParticleBlending(isSprite)
    const diameter = 0.5 * this._options.particleSize * (globalThis.devicePixelRatio ?? 1)
    const rotate = isSprite || determineDoRotateParticles(this._options)
    const points = this.canDrawPoints(rotate, diameter)
    gl.bindVertexArray(this.quadVertexArray)
    if (firstStep) {
      bindParticleTextures(program, texture, this.particleDataTexture, this.particleAgeTexture)
      setProjectionUniforms(program, view.projectionData)

      gl.uniform1i(program.getUniformLocation('u_points'), points ? 1 : 0)
      gl.uniform1i(
        program.getUniformLocation('u_width'),
        this.widthParticleDataTexture
      )
      // The quad's side in pixels. As in screen mode, particleSize is its side in
      // clip units times the width, and clip space is 2 units wide: particles are
      // particleSize / 2 CSS pixels across.
      gl.uniform1f(
        program.getUniformLocation('u_particle_size'),
        diameter
      )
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
      gl.uniform1f(program.getUniformLocation('u_max_age'), this._options.maxAge)
      gl.uniform1f(
        program.getUniformLocation('u_growth_rate'),
        this._options.growthRate ?? this.DEFAULT_GROWTH_RATE
      )
    }
    if (!reuseTextures) {
      const size = this.widthParticleDataTexture
      uploadParticleBuffers(gl, this.outputBuffers, size, size)
    }

    const worldOffset = program.getUniformLocation('u_world_offset')
    for (let copy = view.worldCopies[0]; copy <= view.worldCopies[1]; copy++) {
      gl.uniform1f(worldOffset, copy)
      if (points) gl.drawArraysInstanced(gl.POINTS, 0, 1, this._numParticles)
      else gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this._numParticles)
    }
  }

  private drawComposite(programs: GeographicPrograms): void {
    const view = this.view
    if (!view) return

    if (view.cameraChanged) {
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
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

    gl.bindVertexArray(this.meshVertexArray)
    bindTexture(program, 'u_particle_texture', 0, this.trailTexture)
    bindTexture(program, 'u_colormap_texture', 1, this.colormapTexture)
    bindTexture(program, 'u_velocity_values', 2, this.velocityTexture)
    this.fieldMeta.setUniforms(program, 'u_velocity_grid')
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
    bindTexture(program, 'u_velocity_values', 1, this.velocityTexture)
    this.fieldMeta.setUniforms(program, 'u_velocity_grid')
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
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)

    gl.bindVertexArray(this.fullscreenVertexArray)
    bindTexture(program, 'u_magnitude_texture', 0, this.magnitudeTexture)
    bindTexture(program, 'u_particle_texture', 1, this.trailTexture)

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
    const [maxU, maxV] =
      this.fieldMeta.maxVelocity ??
      (this.colormap ? [this.colormap.end, 0] : [0, 0])
    const maxSpeed = Math.hypot(maxU, maxV)
    // Clip units per second, as in the propagation shader; one clip unit is
    // half the drawing buffer's height in pixels.
    const curve = this.speedCurve
    const clipSpeed =
      curve.exponent === 0
        ? curve.baseFactor
        : curve.factor * Math.pow(maxSpeed, curve.exponent)
    const pixelsPerSecond = clipSpeed * 0.5 * this.height
    if (Number.isNaN(pixelsPerSecond) || pixelsPerSecond <= 0) return Infinity
    return this._options.maxDisplacement / pixelsPerSecond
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
    this.inputBuffers = new ParticleBuffers(gl, this.numParticlesAllocate, a_particle_data, a_particle_age)
    this.outputBuffers = new ParticleBuffers(gl, this.numParticlesAllocate, a_particle_data, a_particle_age)

    // All particles start dormant (zero velocity), so the first propagation
    // step spawns them on screen, with random ages.
    const data = new Float32Array(4 * this._numParticles)
    this.outputBuffers.initialise(data, this.randomAges())

    gl.deleteTexture(this.particleDataTexture)
    gl.deleteTexture(this.particleAgeTexture)
    this.particleDataTexture = this.createDataTexture(gl.RGBA32F)
    this.particleAgeTexture = this.createDataTexture(gl.R32F)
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

  private createDataTexture(internalFormat: number): WebGLTexture {
    const gl = this.gl
    const texture = gl.createTexture()
    if (texture === null) throw new Error('Failed to create texture.')
    gl.bindTexture(gl.TEXTURE_2D, texture)
    const size = this.widthParticleDataTexture
    gl.texStorage2D(gl.TEXTURE_2D, 1, internalFormat, size, size)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindTexture(gl.TEXTURE_2D, null)
    return texture
  }

  private resetTrailTexture(): void {
    // Only allocate storage; attaching it to the fade renderer's framebuffer
    // clears it.
    this.gl.deleteTexture(this.trailTexture)
    this.trailTexture = createTexture(
      this.gl,
      this.gl.LINEAR,
      null,
      this.width,
      this.height
    )
    this.fadeRenderer?.setTrailTexture(this.trailTexture)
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

  private createQuad(): void {
    const gl = this.gl
    const vertexArray = gl.createVertexArray()
    gl.bindVertexArray(vertexArray)
    // A unit quad as a triangle strip, with the texture's v flipped, as the
    // particle renderer of screen mode.
    const positions = new Float32Array([
      0.5, 0.5, -0.5, 0.5, 0.5, -0.5, -0.5, -0.5
    ])
    const texCoords = new Float32Array([1, 0, 0, 0, 1, 1, 0, 1])
    const buffers = [positions, texCoords].map((data, location) => {
      const buffer = createAndFillStaticBuffer(gl, data)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      gl.enableVertexAttribArray(location)
      gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0)
      return buffer
    })
    gl.bindVertexArray(null)
    gl.bindBuffer(gl.ARRAY_BUFFER, null)
    this.quadBuffers = buffers
    this.quadVertexArray = vertexArray
  }

  private deleteQuad(): void {
    this.quadBuffers.forEach(buffer => this.gl.deleteBuffer(buffer))
    this.gl.deleteVertexArray(this.quadVertexArray)
    this.quadBuffers = []
    this.quadVertexArray = null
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
      this.velocityTexture,
      this.fieldMeta,
      this.spawnTableTexture,
      this.spawnTable.width,
      this.spawnTable.height,
      this.view.projectionData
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
        bindTexture(program, 'u_velocity_values', 0, velocityTexture)
        bindTexture(program, 'u_spawn_table', 1, spawnTableTexture)
        bindDensity(
          program,
          mode === 1 && this._options.adaptiveDensity
            ? this.density?.texture
            : undefined
        )
        fieldMeta.setUniforms(program, 'u_velocity_grid')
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

function hasMagnitudeBackground(style: StreamlineStyle): boolean {
  return (
    style === StreamlineStyle.LightParticlesOnMagnitude ||
    style === StreamlineStyle.DarkParticlesOnMagnitude ||
    style === StreamlineStyle.ColoredParticles
  )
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
