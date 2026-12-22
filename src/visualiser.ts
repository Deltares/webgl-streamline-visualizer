import { blendCanvas, blendTransparentCanvas } from './render/canvas-blend'
import { trailSize, validateMaxDisplacement, validateTrailScale } from './render/fade'
import { clampFrameDt } from './utils/frame-time'
import { DensityGrid } from './render/density'
import { PerimeterTree } from './render/perimeter-tree'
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

import { ShaderProgram, bindTexture } from './utils/shader-program'
import { SpeedCurve } from './utils/speedcurve'
import { createTexture } from './utils/textures'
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
  maxStepPixels,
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
  /** Trail texture scale in (0, 1], default 1. Changing it clears existing trails. */
  trailResolutionScale?: number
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
  private ownsVelocityTexture = false
  private velocityTexture: WebGLTexture | null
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

  private get isDensityEnabled(): boolean {
    return Boolean(this._options.adaptiveDensity || this._options.densityHeatmap)
  }

  async initialise(colormap: Colormap): Promise<void> {
    this.colorMap = colormap
    const density = this.isDensityEnabled ? new DensityGrid(this.gl) : null
    const perimeterTree = new PerimeterTree(this.gl, 1)
    const perimeterProgram = new ShaderProgram(
      this.gl,
      new VertexShader(this.gl, fullscreenVertexShaderSource),
      new FragmentShader(this.gl, planarPerimeterFragmentShaderSource)
    )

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
      programRenderFinal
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
    this.fadeRenderer = new FadeRenderer(programFade)
    this.particlePropagator = new ParticlePropagator(
      programUpdateParticles,
      this.width,
      this.height,
      this._numParticles,
      this._options.maxAge,
      speedCurve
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
      this._options.particleOverlayOpacity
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

    // Create a texture to render the particle trails into, and attach it to the
    // fade renderer's frame buffer.
    this.resetTrailTexture()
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
    this.isPerimeterTreeStale = true
    if (this.fadeRenderer) this.fadeRenderer.destruct()
    if (this.particlePropagator) this.particlePropagator.destruct()
    // The sprite renderer shares its shader program with the particle
    // renderer, so only let the latter delete it.
    if (this.spriteRenderer) this.spriteRenderer.destruct(false)
    if (this.particleRenderer) this.particleRenderer.destruct(true)
    if (this.finalRenderer) this.finalRenderer.destruct()
    this.gl.deleteTexture(this.trailTexture)
    if (this.ownsVelocityTexture) this.gl.deleteTexture(this.velocityTexture)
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
      if (this.velocityImage) this.dtMin = this.computeMinimumTimeStep()
      return
    }

    this.width = width
    this.height = height

    this.resetTrailTexture()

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
    if (!this.gl.isTexture(texture)) {
      throw new Error('Expected a live texture from this WebGL context.')
    }
    this.updateVelocityImage({ texture, encoding }, doResetParticles)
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
    if (this.trailTexture && (previous.trailResolutionScale ?? 1) !== (this._options.trailResolutionScale ?? 1)) {
      this.resetTrailTexture()
    }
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
    const { velocityImage: image, velocityTexture, gl } = this
    if (
      (this._options.adaptiveDensity || this._options.densityHeatmap) &&
      image &&
      velocityTexture &&
      this.density?.planar
    ) {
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
        },
        () => gl.drawArrays(gl.POINTS, 0, this._numParticles)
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

  private async compileShaderPrograms(): Promise<
    [ShaderProgram, ShaderProgram, ShaderProgram, ShaderProgram]
  > {
    // Create vertex shaders.
    const particleVertexShader = new VertexShader(
      this.gl,
      particleVertexShaderSource
    )
    const renderVertexShader = new VertexShader(
      this.gl,
      renderVertexShaderSource
    )
    const fadeVertexShader = new VertexShader(this.gl, fadeVertexShaderSource)
    const finalVertexShader = new VertexShader(this.gl, finalVertexShaderSource)

    // Create fragment shaders.
    const placeholderFragmentShader = new FragmentShader(
      this.gl,
      placeholderFragmentShaderSource
    )
    const renderFragmentShader = new FragmentShader(
      this.gl,
      renderFragmentShaderSource
    )
    const fadeFragmentShader = new FragmentShader(
      this.gl,
      fadeFragmentShaderSource
    )
    const finalFragmentShader = new FragmentShader(
      this.gl,
      finalFragmentShaderSource
    )

    // Create shader programs.
    const programUpdateParticles = new ShaderProgram(
      this.gl,
      particleVertexShader,
      placeholderFragmentShader,
      ['v_new_particle_data', 'v_new_particle_age', 'v_new_particle_segment']
    )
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
    const programRenderFinal = new ShaderProgram(
      this.gl,
      finalVertexShader,
      finalFragmentShader
    )

    // Wait until all shader programs have been linked.
    const programs: [
      ShaderProgram,
      ShaderProgram,
      ShaderProgram,
      ShaderProgram
    ] = [
      programUpdateParticles,
      programRenderParticles,
      programFade,
      programRenderFinal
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
    // Convert maximum displacement from drawing buffer pixels to clip
    // coordinates in x- and y-direction. Note that clip coordinates run from -1
    // to 1, hence the factor 2.
    const maxDisplacement = maxStepPixels(this._options)
    const maxDisplacementX = (maxDisplacement / this.width) * 2
    const maxDisplacementY = (maxDisplacement / this.height) * 2

    // Convert the maximum velocity from physical units to clip coordinates,
    // similar to how it is done in the particle propagator shader.
    let [maxU, maxV] = maxVelocity(this.velocityImage)
    const { exponent, factor, baseFactor } = this.speedCurve
    if (exponent === 0) {
      // Particles move at one speed, in any direction with a non-zero component.
      if (maxU > 0) maxU = baseFactor
      if (maxV > 0) maxV = baseFactor
    } else {
      // The curve turns a component c of speed s into factor * c * s^(e - 1).
      // For e <= 1 this is largest at s = c, otherwise at the maximum speed.
      const maxSpeed = Math.hypot(maxU, maxV)
      const curve = (component: number) =>
        component > 0
          ? factor * component *
            Math.pow(exponent <= 1 ? component : maxSpeed, exponent - 1)
          : 0
      maxU = curve(maxU)
      maxV = curve(maxV)
    }
    maxU *= this.height / this.width

    // Compute time step such that the maximum velocity results in the maximum
    // acceptable displacement.
    const dtMinU = maxU > 0 ? maxDisplacementX / maxU : Infinity
    const dtMinV = maxV > 0 ? maxDisplacementY / maxV : Infinity
    const dtMin = Math.min(dtMinU, dtMinV)
    return Number.isFinite(dtMin) && dtMin > 0 ? dtMin : Infinity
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

  private resetTrailTexture(): void {
    // Replace the particle trail texture with a new one of the current size.
    // Only allocate its storage; attaching it to the fade renderer's frame
    // buffer clears it, which avoids uploading a screen-sized array of zeros.
    this.trail = trailSize(this.width, this.height, this._options.trailResolutionScale)
    this.gl.deleteTexture(this.trailTexture)
    this.trailTexture = createTexture(
      this.gl,
      this.gl.LINEAR,
      null,
      this.trail.width,
      this.trail.height
    )
    this.fadeRenderer?.setTrailTexture(this.trailTexture)
  }

  private updateVelocityImage(
    source: VelocityImage | { texture: WebGLTexture; encoding: PlanarVelocityEncoding },
    doResetParticles: boolean
  ): void {
    if (!this.particlePropagator || !this.finalRenderer) {
      throw new Error('Cannot set velocity image for uninitialised visualiser.')
    }
    const previous = this.ownsVelocityTexture ? this.velocityTexture : null
    const external = 'texture' in source
    const velocityImage = external ? source.encoding : source
    const texture = external ? source.texture : source.toPlanarTexture(this.gl, previous)
    if (doResetParticles) this.resetParticles()
    this.ownsVelocityTexture = !external
    if (previous && previous !== texture) this.gl.deleteTexture(previous)
    this.velocityTexture = texture
    this.velocityImage = velocityImage
    this.density?.reset()
    this.isPerimeterTreeStale = true
    this.particlePropagator.setVelocityImage(
      velocityImage,
      this.velocityTexture
    )
    this.finalRenderer.setVelocityImage(velocityImage, this.velocityTexture)
    this.dtMin = this.computeMinimumTimeStep()
  }

  private updatePerimeterTree(): void {
    const perimeterTree = this.perimeterTree
    const program = this.perimeterProgram
    const velocityImage = this.velocityImage
    const velocityTexture = this.velocityTexture
    const speedCurve = this.speedCurve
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
