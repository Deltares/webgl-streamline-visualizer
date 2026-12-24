import { blendCanvas, blendTransparentCanvas } from './render/canvas-blend'
import { resizeTrailTexture, trailSize, validateMaxDisplacement, validateTrailScale } from './render/fade'
import { clampFrameDt } from './utils/frame-time'
import { DensityGrid } from './render/density'
import { PerimeterTree } from './render/perimeter-tree'
import { VelocityMask } from './render/velocity-mask'
import fullscreenVertexShaderSource from './shaders/geo_fullscreen.vert.glsl'
import planarPerimeterFragmentShaderSource from './shaders/planar_perimeter.frag.glsl'
import particleVertexShaderSource from './shaders/particle.vert.glsl'
import renderVertexShaderSource from './shaders/render.vert.glsl'
import fadeVertexShaderSource from './shaders/fade.vert.glsl'
import finalVertexShaderSource from './shaders/final.vert.glsl'

import placeholderFragmentShaderSource from './shaders/placeholder.frag.glsl'
import renderFragmentShaderSource from './shaders/render.frag.glsl'
import fadeFragmentShaderSource from './shaders/fade.frag.glsl'
import finalFragmentShaderSource from './shaders/final.frag.glsl'
import velocityMaskFragmentShaderSource from './shaders/velocity_mask.frag.glsl'

import { ShaderProgram, bindTexture } from './utils/shader-program'
import {
  bindPlanarBlendUniforms,
  blendCoverageChanged,
  clampVelocityBlend,
  linkBlendedSync,
  withBlendedPlanar
} from './render/planar-blend'
import { SpeedCurve } from './utils/speedcurve'
import {
  StreamlineStyle,
  FadeRenderer,
  FinalRenderer,
  ParticlePropagator,
  ParticleRenderer
} from './render'
import { maxVelocity, type PlanarVelocityEncoding, type VelocityImage } from './utils/velocity-image'
import type { Colormap } from './utils/colormap'
import type { BoundingBoxScaling } from './render/final'
import { FragmentShader, VertexShader } from './utils/shader'
import {
  type TrailParticleOptions,
  createParticleTexture,
  particleTextureKey,
  SpriteTextureLoader,
  determineDoDrawSegments,
  determineDoRotateParticles,
  maxStepLength,
  parseCssColor
} from './utils/particle-texture'

export {
  TrailParticleShape,
  type TrailParticleOptions,
  determineDoRotateParticles
} from './utils/particle-texture'

export interface StreamlineVisualiserOptions {
  /** Simulate incoming flow up to five degrees behind the globe horizon. */
  horizonBuffer?: boolean
  /** Seed geographic particles upstream of screen edges where data continues. */
  viewportBuffer?: boolean
  /** Recycle particles exiting the dataset box into incoming boundary flow. */
  inflowSeeding?: boolean
  /** Draw inflow (green), outflow (red), and closed (grey) dataset edges. */
  boundaryOverlay?: boolean
  /** Bias particle respawns toward screen regions below target density. */
  adaptiveDensity?: boolean
  /** Overlay a screen-space particle density heatmap (blue sparse, orange dense). */
  densityHeatmap?: boolean
  style: StreamlineStyle
  particleSize: number
  speedFactor: number
  fadeAmountPerSecond: number
  /**
   * Trail texture size relative to the drawing buffer: a number in (0, 1], 1 by
   * default, or `'auto'`. Lower values render faster but give softer trails.
   * `'auto'` is `min(1, 1 / devicePixelRatio)`, raised where needed to keep
   * particles at least two trail texels wide. A new texture size clears the trails.
   */
  trailResolutionScale?: number | 'auto'
  /**
   * Accuracy of the trails, in CSS pixels; 1 is a good value. Smaller values
   * follow curved flow more closely, larger values render faster.
   *
   * Trails consist of segments of at most 8 times this length. They have no
   * gaps, and are never longer than 8 CSS pixels, unless `maxDisplacement`
   * itself is. Rectangular particles that do not rotate are stamped instead, at
   * most this distance apart; there, larger values can leave gaps.
   *
   * Faster flow takes more steps per frame, up to a limit of 32. Above that,
   * the segments or the distances between stamps become longer.
   */
  maxDisplacement: number
  maxAge: number
  /**
   * Maximum frame time step in seconds used for particle propagation, trail
   * fading, and density updates; 0.1 by default. Set to `Infinity` to disable
   * clamping.
   */
  maxDt?: number
  growthRate?: number
  speedExponent?: number
  particleColor?: string
  spriteUrl?: URL
  trailParticleOptions?: TrailParticleOptions
  particleOverlayOpacity?: number
}

export class StreamlineVisualiser {
  private readonly MAX_NUM_SUBSTEPS = 32
  private readonly DEFAULT_GROWTH_RATE = 5

  private readonly gl: WebGL2RenderingContext
  private width: number
  private height: number
  private isRendering: boolean
  private _numParticles: number
  private programRenderParticles: ShaderProgram | null
  private density: DensityGrid | null = null
  private pendingDensity: DensityGrid | null = null
  private densityInit: Promise<void> | null = null
  private readonly sprites = new SpriteTextureLoader()
  private particleKey?: string
  private isDestroyed = false
  private perimeterTree: PerimeterTree | null = null
  private perimeterProgram: ShaderProgram | null = null
  private blendedPerimeterProgram: ShaderProgram | null = null
  private isPerimeterTreeStale = true
  private speedCurve: SpeedCurve | null = null
  private _options: StreamlineVisualiserOptions

  private fadeRenderer: FadeRenderer | null
  private particlePropagator: ParticlePropagator | null
  private particleRenderer: ParticleRenderer | null
  private finalRenderer: FinalRenderer | null
  private spriteRenderer: ParticleRenderer | null

  private scaling: BoundingBoxScaling
  private trail = { width: 1, height: 1 }
  private trailTexture: WebGLTexture | null
  private velocityImage: PlanarVelocityEncoding | null
  private velocityImageTo: PlanarVelocityEncoding | null = null
  private velocityMask: VelocityMask | null = null
  private velocityTexture: WebGLTexture | null
  private velocityTextureTo: WebGLTexture | null = null
  private maskSources: [VelocityImage | null, VelocityImage | null] = [null, null]
  private _velocityBlend = 0
  private lastPerimeterBlend = 0
  private colorMap: Colormap | null
  private dtMin: number

  private readonly applyBlend: typeof blendCanvas

  constructor(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    numParticles: number,
    options: StreamlineVisualiserOptions,
    transparentCanvas = false
  ) {
    this.applyBlend = transparentCanvas ? blendTransparentCanvas : blendCanvas
    this.gl = gl
    this.width = width
    this.height = height
    this.isRendering = false
    this._numParticles = numParticles
    this.programRenderParticles = null
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    this._options = { ...options }

    this.fadeRenderer = null
    this.particlePropagator = null
    this.particleRenderer = null
    this.finalRenderer = null
    this.spriteRenderer = null

    this.scaling = { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 }
    this.trailTexture = null
    this.velocityImage = null
    this.velocityTexture = null
    this.colorMap = null
    this.dtMin = Infinity
  }

  get isInitialised(): boolean {
    return (
      this.particlePropagator !== null &&
      this.particleRenderer !== null &&
      this.finalRenderer !== null
    )
  }

  get options(): StreamlineVisualiserOptions {
    return { ...this._options }
  }

  get numParticles(): number {
    return this._numParticles
  }

  /** Current time-interpolation blend factor in `[0, 1]`. */
  get velocityBlend(): number {
    return this._velocityBlend
  }

  private get isDensityEnabled(): boolean {
    return Boolean(this._options.adaptiveDensity || this._options.densityHeatmap)
  }

  async initialise(colormap: Colormap): Promise<void> {
    this.colorMap = colormap
    const density = this.isDensityEnabled ? new DensityGrid(this.gl) : null
    const perimeterTree = new PerimeterTree(this.gl, 1)
    const perimeterProgram = this.createPerimeterProgram(false)

    const [
      densityResult,
      perimeterTreeResult,
      perimeterProgramResult,
      programsResult
    ] = await Promise.allSettled([
      density ? density.initialise() : Promise.resolve(),
      perimeterTree.initialise(),
      perimeterProgram.link(),
      this.compileShaderPrograms()
    ])
    if (
      this.isDestroyed ||
      densityResult.status === 'rejected' ||
      perimeterTreeResult.status === 'rejected' ||
      perimeterProgramResult.status === 'rejected' ||
      programsResult.status === 'rejected'
    ) {
      density?.destruct()
      perimeterTree.destruct()
      perimeterProgram.destruct()
      if (programsResult.status === 'fulfilled') {
        for (const program of programsResult.value) {
          program.destruct()
        }
      }
      if (this.isDestroyed) return
      const firstRejected = [
        densityResult,
        perimeterTreeResult,
        perimeterProgramResult,
        programsResult
      ].find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected'
      )
      throw firstRejected!.reason
    }
    const programs = programsResult.value
    this.density = density
    this.perimeterTree = perimeterTree
    this.perimeterProgram = perimeterProgram
    this.isPerimeterTreeStale = true
    const [
      programUpdateParticles,
      programRenderParticles,
      programFade,
      programRenderFinal,
      programVelocityMask
    ] = programs

    // Store the particle renderer program for when we want to create a sprite
    // renderer when the options change.
    this.programRenderParticles = programRenderParticles

    // Create a texture to use as the particle sprite.
    const particleTexture = this.createParticleTexture()

    // Compute speed curve based on the colormap and options.
    const speedCurve = StreamlineVisualiser.computeSpeedCurve(
      colormap,
      this._options
    )
    this.speedCurve = speedCurve

    // Create and the renderers for the different stages of the visualisation.
    this.velocityMask = new VelocityMask(programVelocityMask)
    this.fadeRenderer = new FadeRenderer(programFade)
    this.particlePropagator = new ParticlePropagator(
      programUpdateParticles,
      this.width,
      this.height,
      this._numParticles,
      this._options.maxAge,
      speedCurve,
      () => this.createUpdateParticlesProgram(true)
    )

    this.particleRenderer = new ParticleRenderer(programRenderParticles, {
      width: this.width,
      height: this.height,
      numParticles: this._numParticles,
      particleSize: this._options.particleSize,
      particleTexture,
      isSpriteRenderer: false,
      maxAge: this._options.maxAge,
      growthRate: this._options.growthRate ?? this.DEFAULT_GROWTH_RATE,
      doRotateParticles: determineDoRotateParticles(this._options),
      doDrawSegments: determineDoDrawSegments(this._options)
    })
    this.finalRenderer = new FinalRenderer(
      programRenderFinal,
      this._options.style,
      colormap,
      this._options.particleOverlayOpacity,
      () => this.createRenderFinalProgram(true)
    )

    this.finalRenderer.boundaryOverlay = !!this._options.boundaryOverlay
    this.finalRenderer.particleColor = parseCssColor(
      this._options.particleColor ?? 'black'
    )

    this.fadeRenderer.initialise()
    this.particlePropagator.initialise()
    this.finalRenderer.initialise()

    // If we have a sprite URL, also create a sprite renderer to draw it over
    // the particle trail at the end of rendering every frame.
    await this.sprites.update(this.gl, this._options, this.applySprite)
    if (this.isDestroyed) return

    // Create a texture to render the particle trails into, and attach it to the
    // fade renderer's frame buffer.
    this.updateTrailTexture()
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
    this.isDestroyed = true
    this.sprites.cancel()
    this.gl.useProgram(null)
    this.pendingDensity?.destruct()
    this.pendingDensity = null
    this.density?.destruct()
    this.density = null
    this.densityInit = null
    this.perimeterTree?.destruct()
    this.perimeterTree = null
    this.perimeterProgram?.destruct()
    this.perimeterProgram = null
    this.blendedPerimeterProgram?.destruct()
    this.blendedPerimeterProgram = null
    this.isPerimeterTreeStale = true
    if (this.fadeRenderer) this.fadeRenderer.destruct()
    if (this.particlePropagator) this.particlePropagator.destruct()
    // The sprite renderer shares its shader program with the particle
    // renderer, so only let the latter delete it.
    if (this.spriteRenderer) this.spriteRenderer.destruct(false)
    if (this.particleRenderer) this.particleRenderer.destruct(true)
    if (this.finalRenderer) this.finalRenderer.destruct()
    this.gl.deleteTexture(this.trailTexture)
    this.velocityMask?.destruct()
    this.maskSources = [null, null]
    this.velocityImageTo = null
    this.velocityTextureTo = null
  }

  setScaling(scaling: BoundingBoxScaling): void {
    this.scaling = scaling
  }

  setDimensions(width: number, height: number): void {
    if (!this.particlePropagator || !this.particleRenderer) {
      throw new Error('Cannot set dimensions for uninitialised visualiser.')
    }
    if (this.width === width && this.height === height) {
      // Browser zoom can change only the device pixel ratio.
      this.updateTrailTexture()
      if (this.velocityImage) this.dtMin = this.computeMinimumTimeStep()
      return
    }

    this.width = width
    this.height = height

    this.updateTrailTexture()

    this.particlePropagator.setDimensions(width, height)
    this.particleRenderer.setDimensions(width, height)
    this.isPerimeterTreeStale = true
    if (this.spriteRenderer) {
      this.spriteRenderer.setDimensions(width, height)
    }

    if (this.velocityImage) {
      // We need to recompute the time step because our pixel size has changed.
      this.dtMin = this.computeMinimumTimeStep()
    }
  }

  setNumParticles(numParticles: number): void {
    if (!this.particlePropagator || !this.particleRenderer) {
      throw new Error(
        'Cannot set number of particles for uninitialised visualiser.'
      )
    }
    if (this._numParticles === numParticles) return
    this.density?.reset()

    this.resetParticles()

    this._numParticles = numParticles

    this.particlePropagator.setNumParticles(numParticles)
    this.particleRenderer.setNumParticles(numParticles)
    this.spriteRenderer?.setNumParticles(numParticles)
  }

  setColorMap(colorMap: Colormap): void {
    if (!this.finalRenderer || !this.particlePropagator) {
      throw new Error('Cannot set colormap for uninitialised visualiser.')
    }
    this.colorMap = colorMap
    this.finalRenderer.setColorMap(this.colorMap)

    this.updateSpeedCurve(colorMap)
  }

  private updateSpeedCurve(colorMap: Colormap): void {
    const curve = StreamlineVisualiser.computeSpeedCurve(
      colorMap,
      this._options
    )
    this.speedCurve = curve
    this.particlePropagator!.setSpeedCurve(curve)
    if (this.velocityImage) this.dtMin = this.computeMinimumTimeStep()
    this.isPerimeterTreeStale = true
  }

  setVelocityImage(
    velocityImage: VelocityImage,
    doResetParticles: boolean
  ): void {
    this.updateVelocityImage(velocityImage, doResetParticles)
  }

  /**
   * Sets two velocity images and a blend factor in `[0, 1]` for GPU time
   * interpolation. Use {@link setVelocityBlend} to scrub between them without
   * re-uploading textures or resetting particles.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityImages(
    from: VelocityImage,
    to: VelocityImage,
    blend: number,
    doResetParticles: boolean
  ): void {
    if (!this.canUpdateVelocity()) return
    const clamped = clampVelocityBlend(blend)
    checkVelocityImage(from)
    checkVelocityImage(to)
    const [textureFrom, textureTo] = this.uploadMaskPair(from, to)
    this.applyVelocityState(from, textureFrom, to, textureTo, clamped, doResetParticles)
  }

  private uploadMaskPair(
    from: VelocityImage,
    to: VelocityImage
  ): [WebGLTexture, WebGLTexture] {
    const mask = this.velocityMask!
    if (from === to) {
      const [s0, s1] = this.maskSources
      if (from === s1 && mask.textureOf(1)) {
        mask.swap()
        this.maskSources = [s1, s0]
      }
      const existing = from === this.maskSources[0] ? mask.textureOf(0) : null
      const texture = existing ?? mask.update(from, 0)
      mask.release(1)
      this.maskSources = [from, null]
      return [texture, texture]
    }
    let [s0, s1] = this.maskSources
    if ((from === s1 && mask.textureOf(1)) || (to === s0 && mask.textureOf(0))) {
      mask.swap()
      ;[s0, s1] = [s1, s0]
      this.maskSources = [s0, s1]
    }
    let t0 = from === s0 ? mask.textureOf(0) : null
    if (!t0) {
      t0 = mask.update(from, 0)
      this.maskSources = [from, this.maskSources[1]]
    }
    let t1 = to === s1 ? mask.textureOf(1) : null
    if (!t1) {
      t1 = mask.update(to, 1)
      this.maskSources = [this.maskSources[0], to]
    }
    return [t0, t1]
  }

  /**
   * Use a caller-owned TEXTURE_2D from this context, with the same row order
   * as VelocityImage. Use LINEAR filtering and CLAMP_TO_EDGE on both axes.
   * Store normalized U/V in R/G, with alpha 1 for valid pixels and transparent
   * black for missing pixels. RGB textures must contain only valid pixels.
   * Keep the texture alive while in use. Call again after updating its contents
   * to refresh density and inflow, passing false to preserve particle state.
   */
  setVelocityTexture(
    texture: WebGLTexture,
    encoding: PlanarVelocityEncoding,
    doResetParticles: boolean
  ): void {
    this.assertLiveTexture(texture)
    this.updateVelocityImage({ texture, encoding }, doResetParticles)
  }

  /**
   * Sets a pair of caller-owned planar velocity textures and a blend factor in
   * `[0, 1]` for GPU time interpolation without texture uploads. Both textures
   * must follow the {@link setVelocityTexture} format and lifetime contract.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityTextures(
    fromTexture: WebGLTexture,
    fromEncoding: PlanarVelocityEncoding,
    toTexture: WebGLTexture,
    toEncoding: PlanarVelocityEncoding,
    blend: number,
    doResetParticles: boolean
  ): void {
    if (!this.canUpdateVelocity()) return
    const clamped = clampVelocityBlend(blend)
    this.assertLiveTexture(fromTexture)
    this.assertLiveTexture(toTexture)
    this.velocityMask!.release()
    this.maskSources = [null, null]
    this.applyVelocityState(
      fromEncoding,
      fromTexture,
      toEncoding,
      toTexture,
      clamped,
      doResetParticles
    )
  }

  private assertLiveTexture(texture: WebGLTexture): void {
    if (!this.gl.isTexture(texture)) {
      throw new Error('Expected a live texture from this WebGL context.')
    }
  }

  private canUpdateVelocity(): boolean {
    if (this.isDestroyed) return false
    if (!this.particlePropagator || !this.finalRenderer || !this.velocityMask) {
      throw new Error('Cannot set velocity image for uninitialised visualiser.')
    }
    return true
  }

  /**
   * Asynchronously pre-compiles and links the planar GPU time-interpolation
   * shaders so the first {@link setVelocityImages} or
   * {@link setVelocityTextures} call does not stall the main thread.
   */
  async prepareBlended(): Promise<void> {
    if (this.isDestroyed || !this.particlePropagator || !this.finalRenderer) {
      return
    }
    const programs: ShaderProgram[] = [
      this.particlePropagator.ensureBlendedProgram(),
      this.finalRenderer.ensureBlendedProgram()
    ]
    if (this._options.inflowSeeding) {
      if (!this.blendedPerimeterProgram) {
        this.blendedPerimeterProgram = this.createPerimeterProgram(true)
      }
      programs.push(this.blendedPerimeterProgram)
    }
    await Promise.all(programs.map(p => p.link()))
  }

  /**
   * Updates only the GPU time-interpolation blend factor (`[0, 1]`), without
   * uploading textures or resetting particles. Has no effect when only a
   * single velocity field is active.
   *
   * @throws {RangeError} if `blend` is not finite.
   */
  setVelocityBlend(blend: number): void {
    const clamped = clampVelocityBlend(blend)
    if (!this.velocityTextureTo || clamped === this._velocityBlend) return
    const prev = this._velocityBlend
    this._velocityBlend = clamped
    this.particlePropagator?.setVelocityBlend(clamped)
    this.finalRenderer?.setVelocityBlend(clamped)
    const coverageChanged = blendCoverageChanged(prev, clamped)
    if (coverageChanged || Math.abs(clamped - this.lastPerimeterBlend) >= 0.05) {
      this.isPerimeterTreeStale = true
    }
    if (coverageChanged) {
      this.density?.reset()
    }
  }

  async updateOptions(options: Partial<StreamlineVisualiserOptions>) {
    if (
      !this.colorMap ||
      !this.particlePropagator ||
      !this.particleRenderer ||
      !this.finalRenderer
    ) {
      throw new Error('Cannot update options for an uninitialised visualiser.')
    }
    const previous = this._options
    validateTrailScale(options.trailResolutionScale)
    validateMaxDisplacement(options.maxDisplacement)
    this._options = { ...previous, ...options }
    this.updateTrailTexture()
    const wasDensityActive = !!(
      previous.adaptiveDensity || previous.densityHeatmap
    )
    const isDensityActive = !!(
      this._options.adaptiveDensity || this._options.densityHeatmap
    )
    if (
      (!wasDensityActive && isDensityActive) ||
      previous.maxAge !== this._options.maxAge
    ) {
      this.density?.reset()
    }

    // Also depends on the trail particle options, which callers may mutate.
    if (this.velocityImage) {
      this.dtMin = this.computeMinimumTimeStep()
    }

    if (previous.maxAge !== this._options.maxAge)
      this.particlePropagator.setMaxAge(this._options.maxAge)
    this.particleRenderer.setMaxAge(this._options.maxAge)
    if (this.spriteRenderer) {
      this.spriteRenderer.setMaxAge(this._options.maxAge)
    }

    if (previous.speedFactor !== this._options.speedFactor ||
        previous.speedExponent !== this._options.speedExponent) {
      this.updateSpeedCurve(this.colorMap)
    }

    const growthRate = this._options.growthRate ?? this.DEFAULT_GROWTH_RATE
    this.particleRenderer.particleSize = this._options.particleSize
    this.particleRenderer.growthRate = growthRate

    if (this.spriteRenderer) {
      this.spriteRenderer.particleSize = this._options.particleSize
      this.spriteRenderer.growthRate = growthRate
    }

    this.finalRenderer.style = this._options.style
    this.finalRenderer.particleOverlayOpacity =
      this._options.particleOverlayOpacity ?? 1.0
    this.finalRenderer.boundaryOverlay = !!this._options.boundaryOverlay
    if (previous.particleColor !== this._options.particleColor) {
      this.finalRenderer.particleColor = parseCssColor(this._options.particleColor ?? 'black')
    }
    if (this.particleKey !== particleTextureKey(this._options)) {
      this.particleRenderer.setParticleTexture(this.createParticleTexture())
    }

    const doRotateParticles = determineDoRotateParticles(this._options)
    this.particleRenderer.setDoRotateParticles(doRotateParticles)
    this.particleRenderer.doDrawSegments = determineDoDrawSegments(this._options)

    const pending = this.sprites.update(this.gl, this._options, this.applySprite)
    if (pending) await pending
    if (isDensityActive) {
      await this.ensureDensity()
    }
  }

  private readonly applySprite = (spriteTexture: WebGLTexture | null): void => {
    if (!spriteTexture) {
      this.spriteRenderer?.destruct(false)
      this.spriteRenderer = null
    } else {
      const programRenderParticles = this.programRenderParticles
      if (!programRenderParticles) throw new Error('Particle shaders are not ready.')
      if (this.spriteRenderer) {
        this.spriteRenderer.setParticleTexture(spriteTexture)
      } else {
        this.spriteRenderer = new ParticleRenderer(programRenderParticles, {
          width: this.width,
          height: this.height,
          numParticles: this._numParticles,
          particleSize: this._options.particleSize,
          particleTexture: spriteTexture,
          isSpriteRenderer: true,
          maxAge: this._options.maxAge,
          growthRate: this._options.growthRate ?? this.DEFAULT_GROWTH_RATE,
          doRotateParticles: true,
          doDrawSegments: false
        })
      }
    }
  }

  private async ensureDensity(): Promise<void> {
    if (this.density || this.isDestroyed) return
    if (!this.densityInit) {
      const density = new DensityGrid(this.gl)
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

  renderFrame(dt: number) {
    // Return immediately if we are not rendering.
    if (!this.isRendering) return
    if (
      !this.fadeRenderer ||
      !this.particlePropagator ||
      !this.particleRenderer ||
      !this.finalRenderer ||
      !this.trailTexture
    ) {
      throw new Error(
        'Visualiser was not initialised before attempting to render frame.'
      )
    }

    // Large time steps (which may occur e.g. when the window loses focus) will
    // result in undesirable synchronisation of the particle ages: all particles
    // will die and be reborn simultaneously because they suddenly all exceed
    // their maximum age. If we have a time step larger than 10% of the maximum
    // age, regenerate particles. Evaluated against raw dt before clamping so
    // tab-resume pauses still de-synchronise particle ages.
    if (Number.isFinite(dt) && dt > 0.1 * this._options.maxAge) {
      this.particlePropagator.resetAges()
    }

    // Clamp frame dt to prevent substep death spirals on slow frames and
    // large jumps/fade-outs when resuming a backgrounded tab.
    const clampedDt = clampFrameDt(dt, this._options.maxDt)

    if (this._options.inflowSeeding && this.isPerimeterTreeStale) {
      this.updatePerimeterTree()
    }

    // Fade the particle trails once by an amount proportional to the clamped
    // time step. The fade renderer leaves the trail texture bound, so the
    // particles of all substeps below are rendered on top of it to produce the
    // fading "comet trails".
    this.gl.viewport(0, 0, this.trail.width, this.trail.height)
    this.fadeRenderer.render(this.computeFadeAmount(clampedDt))

    // Check whether we need to do any substepping.
    const needSubstepping = clampedDt > this.dtMin
    // Never do more than a certain number of substeps. Round up, so that steps
    // stay within the maximum displacement; the tolerance absorbs rounding errors.
    const numSubSteps = needSubstepping
      ? Math.min(Math.ceil(clampedDt / this.dtMin - 1e-3), this.MAX_NUM_SUBSTEPS)
      : 1
    const dtSub = needSubstepping ? clampedDt / numSubSteps : clampedDt
    for (let i = 0; i < numSubSteps; i++) {
      // Update the particle positions into an output buffer.
      this.particlePropagator.update(
        dtSub,
        this._options.adaptiveDensity ? this.density?.texture : undefined,
        this._options.inflowSeeding,
        this.perimeterTree?.texture,
        i === 0
      )

      // Use the updated particle position to render sprites at those locations.
      this.particleRenderer.render(this.particlePropagator.buffers, undefined, i === 0)
    }

    // Finally, render the velocity magnitude with the particles (and trails)
    // blended with it.
    this.gl.viewport(0, 0, this.width, this.height)
    this.finalRenderer.render(this.trailTexture, this.scaling, this.applyBlend)

    if (this.spriteRenderer) {
      // Render the sprite in the final position, on top of everything.
      this.spriteRenderer.render(this.particlePropagator.buffers, this.scaling, true, this.applyBlend)
    }
    this.updateDensity(clampedDt, this.particlePropagator.buffers.data)
  }

  private updateDensity(dt: number, particleData: WebGLBuffer): void {
    const {
      velocityImage: image,
      velocityTexture,
      velocityImageTo: imageTo,
      velocityTextureTo,
      gl
    } = this
    if (
      (this._options.adaptiveDensity || this._options.densityHeatmap) &&
      image &&
      velocityTexture &&
      this.density?.planar
    ) {
      const isBlended = Boolean(imageTo && velocityTextureTo)
      this.density.update(
        dt,
        this.width,
        this.height,
        this._numParticles,
        particleData,
        this.density.planar,
        p => {
          bindTexture(p, 'u_velocity_values', 0, velocityTexture)
          gl.uniform4f(
            p.getUniformLocation('u_decode'),
            image.uScale,
            image.vScale,
            image.uOffset,
            image.vOffset
          )
          if (isBlended && imageTo && velocityTextureTo) {
            bindPlanarBlendUniforms(
              p,
              1,
              velocityTextureTo,
              imageTo,
              this._velocityBlend
            )
          }
        },
        () => gl.drawArrays(gl.POINTS, 0, this._numParticles),
        false,
        isBlended
      )
      if (this._options.densityHeatmap)
        this.density.overlay(this.width, this.height, this.scaling)
    }
  }

  /**
   * Re-draws the final composite pass with the current scaling, without
   * advancing particles. Use this to render world copies at different offsets:
   * call setScaling() with the shifted bbox, then renderCopy().
   *
   * Must be called after renderFrame() in the same frame.
   */
  renderCopy(): void {
    if (!this.isRendering) return
    if (!this.finalRenderer || !this.trailTexture) return

    this.finalRenderer.render(this.trailTexture, this.scaling, this.applyBlend)

    if (this.spriteRenderer) {
      this.spriteRenderer.render(this.particlePropagator!.buffers, this.scaling, true, this.applyBlend)
    }
    if (this._options.densityHeatmap)
      this.density?.overlay(this.width, this.height, this.scaling)
  }

  private createUpdateParticlesProgram(blended: boolean): ShaderProgram {
    return new ShaderProgram(
      this.gl,
      new VertexShader(
        this.gl,
        withBlendedPlanar(particleVertexShaderSource, blended)
      ),
      new FragmentShader(this.gl, placeholderFragmentShaderSource),
      ['v_new_particle_data', 'v_new_particle_age', 'v_new_particle_segment'],
      { a_particle_data: 0, a_particle_age: 1 }
    )
  }

  private createRenderFinalProgram(blended: boolean): ShaderProgram {
    return new ShaderProgram(
      this.gl,
      new VertexShader(this.gl, finalVertexShaderSource),
      new FragmentShader(
        this.gl,
        withBlendedPlanar(finalFragmentShaderSource, blended)
      ),
      undefined,
      { a_position: 0, a_tex_coord: 1 }
    )
  }

  private createPerimeterProgram(blended: boolean): ShaderProgram {
    return new ShaderProgram(
      this.gl,
      new VertexShader(this.gl, fullscreenVertexShaderSource),
      new FragmentShader(
        this.gl,
        withBlendedPlanar(planarPerimeterFragmentShaderSource, blended)
      )
    )
  }

  private async compileShaderPrograms(): Promise<
    [ShaderProgram, ShaderProgram, ShaderProgram, ShaderProgram, ShaderProgram]
  > {
    // Create vertex shaders.
    const renderVertexShader = new VertexShader(
      this.gl,
      renderVertexShaderSource
    )
    const fadeVertexShader = new VertexShader(this.gl, fadeVertexShaderSource)

    // Create fragment shaders.
    const renderFragmentShader = new FragmentShader(
      this.gl,
      renderFragmentShaderSource
    )
    const fadeFragmentShader = new FragmentShader(
      this.gl,
      fadeFragmentShaderSource
    )

    // Create shader programs.
    const programUpdateParticles = this.createUpdateParticlesProgram(false)
    const programRenderParticles = new ShaderProgram(
      this.gl,
      renderVertexShader,
      renderFragmentShader
    )
    const programFade = new ShaderProgram(
      this.gl,
      fadeVertexShader,
      fadeFragmentShader
    )
    const programRenderFinal = this.createRenderFinalProgram(false)
    const programVelocityMask = new ShaderProgram(
      this.gl,
      new VertexShader(this.gl, fullscreenVertexShaderSource),
      new FragmentShader(this.gl, velocityMaskFragmentShaderSource)
    )

    // Wait until all shader programs have been linked.
    const programs: [
      ShaderProgram,
      ShaderProgram,
      ShaderProgram,
      ShaderProgram,
      ShaderProgram
    ] = [
      programUpdateParticles,
      programRenderParticles,
      programFade,
      programRenderFinal,
      programVelocityMask
    ]
    try {
      await Promise.all(programs.map(program => program.link()))
    } catch (error) {
      programs.forEach(program => program.destruct())
      throw error
    }

    return programs
  }

  private computeMinimumTimeStep(): number {
    if (!this.velocityImage || !this.speedCurve) {
      throw new Error(
        'Cannot compute minimum time step if velocity image was not set.'
      )
    }
    const maxSpeedFrom = Math.hypot(...maxVelocity(this.velocityImage))
    const maxSpeedTo = this.velocityImageTo
      ? Math.hypot(...maxVelocity(this.velocityImageTo))
      : 0
    const maxSpeed = Math.max(maxSpeedFrom, maxSpeedTo)
    // Nothing moves, even if the speed curve ignores the magnitude.
    if (maxSpeed === 0) return Infinity
    return this.speedCurve.minimumTimeStep(
      maxSpeed,
      this.height,
      maxStepLength(this._options)
    )
  }

  private createParticleTexture(): WebGLTexture {
    const texture = createParticleTexture(this.gl, this._options)
    this.particleKey = particleTextureKey(this._options)
    return texture
  }

  private computeFadeAmount(dt: number): number {
    const fadeAmount = this._options.fadeAmountPerSecond * dt
    // We render the alpha channel with 8-bit precision, so we cannot represent
    // amounts below 1/255. If our fade amount is below this number, randomly
    // fade the texture by 1/255, with a probability proportional to the
    // desired fade amount.
    const fadeAmountMin = 1 / 255
    if (fadeAmount >= fadeAmountMin) return fadeAmount
    const fadeProbability = fadeAmount / fadeAmountMin
    return Math.random() < fadeProbability ? fadeAmountMin : 0 // NOSONAR(S2245) - Non-cryptographic random used for visual effect
  }

  private resetParticles(): void {
    // Reset particle positions and ages.
    this.particlePropagator?.resetBuffers()
    // Clear rendered particle trails; the texture still has the right size.
    this.fadeRenderer?.clear()
  }

  private updateTrailTexture(): void {
    const trail = trailSize(this.width, this.height, this._options)
    const texture = resizeTrailTexture(this.gl, this.trailTexture, this.trail, trail)
    if (texture === this.trailTexture) return
    this.trail = trail
    this.trailTexture = texture
    this.fadeRenderer?.setTrailTexture(texture)
  }

  private updateVelocityImage(
    source: VelocityImage | { texture: WebGLTexture; encoding: PlanarVelocityEncoding },
    doResetParticles: boolean
  ): void {
    // A late response must not touch a context that may still be in use.
    if (!this.canUpdateVelocity()) return
    const external = 'texture' in source
    const velocityImage = external ? source.encoding : source
    const texture = external ? source.texture : this.velocityMask!.update(source, 0)
    if (external) {
      this.velocityMask!.release()
      this.maskSources = [null, null]
    } else {
      this.velocityMask!.release(1)
      this.maskSources = [source, null]
    }
    this.applyVelocityState(velocityImage, texture, null, null, 0, doResetParticles)
  }

  private applyVelocityState(
    fromImage: PlanarVelocityEncoding,
    fromTexture: WebGLTexture,
    toImage: PlanarVelocityEncoding | null,
    toTexture: WebGLTexture | null,
    blend: number,
    doResetParticles: boolean
  ): void {
    if (toImage && toTexture) {
      this.linkBlendedProgramsSync()
    }
    if (doResetParticles) this.resetParticles()
    this.velocityImage = fromImage
    this.velocityTexture = fromTexture
    this.velocityImageTo = toImage
    this.velocityTextureTo = toTexture
    this._velocityBlend = blend
    this.lastPerimeterBlend = blend
    this.density?.reset()
    this.isPerimeterTreeStale = true
    if (toImage && toTexture) {
      this.particlePropagator!.setVelocityImages(
        fromImage,
        fromTexture,
        toImage,
        toTexture,
        blend
      )
      this.finalRenderer!.setVelocityImages(
        fromImage,
        fromTexture,
        toImage,
        toTexture,
        blend
      )
    } else {
      this.particlePropagator!.setVelocityImage(fromImage, fromTexture)
      this.finalRenderer!.setVelocityImage(fromImage, fromTexture)
    }
    this.dtMin = this.computeMinimumTimeStep()
  }

  private linkBlendedProgramsSync(): void {
    const prop = this.particlePropagator!
    const final = this.finalRenderer!
    const programs: ShaderProgram[] = [
      prop.ensureBlendedProgram(),
      final.ensureBlendedProgram()
    ]
    try {
      ShaderProgram.linkAllSync(programs)
    } catch (error) {
      prop.discardUnlinkedBlended()
      final.discardUnlinkedBlended()
      throw error
    }
  }

  private getPerimeterProgram(blended: boolean): ShaderProgram | null {
    if (!blended) return this.perimeterProgram
    this.blendedPerimeterProgram = linkBlendedSync(
      this.blendedPerimeterProgram,
      () => this.createPerimeterProgram(true)
    )
    return this.blendedPerimeterProgram
  }

  private updatePerimeterTree(): void {
    const perimeterTree = this.perimeterTree
    const velocityImage = this.velocityImage
    const velocityTexture = this.velocityTexture
    const velocityImageTo = this.velocityImageTo
    const velocityTextureTo = this.velocityTextureTo
    const speedCurve = this.speedCurve
    const isBlended = Boolean(velocityImageTo && velocityTextureTo)
    const program = this.getPerimeterProgram(isBlended)
    if (
      !perimeterTree ||
      !program ||
      !velocityImage ||
      !velocityTexture ||
      !speedCurve ||
      this.width <= 0 ||
      this.height <= 0
    ) {
      return
    }
    const gl = this.gl
    perimeterTree.updateRow(0, () => {
      program.use()
      bindTexture(program, 'u_velocity_texture', 0, velocityTexture)
      if (isBlended && velocityImageTo && velocityTextureTo) {
        bindPlanarBlendUniforms(
          program,
          1,
          velocityTextureTo,
          velocityImageTo,
          this._velocityBlend
        )
      }
      gl.uniform1f(
        program.getUniformLocation('u_aspect_ratio'),
        this.height / this.width
      )
      gl.uniform2f(
        program.getUniformLocation('u_scale_in'),
        velocityImage.uScale,
        velocityImage.vScale
      )
      gl.uniform2f(
        program.getUniformLocation('u_offset_in'),
        velocityImage.uOffset,
        velocityImage.vOffset
      )
      gl.uniform1f(
        program.getUniformLocation('u_speed_factor'),
        speedCurve.exponent === 0 ? speedCurve.baseFactor : speedCurve.factor
      )
      gl.uniform1f(
        program.getUniformLocation('u_speed_exponent'),
        speedCurve.exponent
      )
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    })
    this.lastPerimeterBlend = this._velocityBlend
    this.isPerimeterTreeStale = false
  }

  private static computeSpeedCurve(
    colormap: Colormap,
    options: StreamlineVisualiserOptions
  ): SpeedCurve {
    return SpeedCurve.fromExponentFactorAndSpeed(
      options.speedExponent ?? 1.0,
      options.speedFactor,
      colormap.end
    )
  }
}

function checkVelocityImage(image: VelocityImage): 3 | 4 {
  return image.numChannels
}
