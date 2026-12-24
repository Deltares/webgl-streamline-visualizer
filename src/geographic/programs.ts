import { countProgram } from '../render/density'
import particleVertexBody from '../shaders/geo_particle.vert.glsl'
import perimeterVertexBody from '../shaders/geo_perimeter.vert.glsl'
import perimeterFragmentSource from '../shaders/geo_perimeter.frag.glsl'
import renderVertexBody from '../shaders/geo_render.vert.glsl'
import finalVertexBody from '../shaders/geo_final.vert.glsl'
import placeholderFragmentSource from '../shaders/placeholder.frag.glsl'
import renderFragmentSource from '../shaders/render.frag.glsl'
import finalFragmentSource from '../shaders/geo_final.frag.glsl'
import magnitudeFragmentSource from '../shaders/geo_magnitude.frag.glsl'

import { FragmentShader, VertexShader } from '../utils/shader'
import { withGeographicFieldDefines } from './blended-shaders'
import { ShaderProgram } from '../utils/shader-program'

/**
 * MapLibre's shader data for the current projection
 * (`CustomRenderMethodInput.shaderData`).
 */
export interface ProjectionShaderData {
  /** Changes whenever the other properties change; used as cache key. */
  variantName: string
  /** Declares `projectTile` and the `u_projection_*` uniforms. */
  vertexShaderPrelude: string
  define: string
}

/**
 * MapLibre's projection uniforms for the current frame
 * (`CustomRenderMethodInput.defaultProjectionData`), for which `projectTile`
 * takes Web Mercator in 0..1.
 */
export interface ProjectionUniformData {
  mainMatrix: ArrayLike<number>
  fallbackMatrix: ArrayLike<number>
  tileMercatorCoords: ArrayLike<number>
  clippingPlane: ArrayLike<number>
  projectionTransition: number
}

/**
 * Fixed attribute locations, so that vertex arrays work with every projection
 * variant of a program.
 */
export const ATTRIBUTE_LOCATIONS = {
  propagate: { a_particle_data: 0, a_particle_age: 1 },
  render: { a_position: 0, particle_data: 1, particle_age: 2, particle_segment: 3 },
  final: { a_mercator: 0 },
  arrow: { a_corner: 0 }
} as const

/** Assembles a geographic vertex shader with MapLibre's prelude. */
export function assembleVertexShader(
  shaderData: ProjectionShaderData,
  body: string
): string {
  return `#version 300 es\n${shaderData.vertexShaderPrelude}\n${shaderData.define}\n${body}`
}

/** The programs of geographic mode, for one projection variant. */
export class GeographicPrograms {
  private _count: ShaderProgram | null
  private pendingCount: ShaderProgram | null = null
  private countInit: Promise<ShaderProgram | null> | null = null
  private countFailed = false
  private isDestroyed = false

  private constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly shaderData: ProjectionShaderData,
    readonly propagate: ShaderProgram,
    readonly render: ShaderProgram,
    readonly final: ShaderProgram,
    readonly magnitude: ShaderProgram,
    readonly perimeter: ShaderProgram,
    count: ShaderProgram | null
  ) {
    this._count = count
  }

  get count(): ShaderProgram | null {
    return this._count
  }

  /**
   * Returns the density count program if compiled; otherwise kicks off
   * asynchronous compilation and returns null until ready.
   */
  getCount(onReady?: () => void): ShaderProgram | null {
    if (this._count) return this._count
    if (!this.countInit && !this.countFailed && !this.isDestroyed) {
      this.ensureCount(onReady).catch(() => {})
    }
    return null
  }

  /** Compiles the density count program on demand and resolves when ready. */
  async ensureCount(onReady?: () => void): Promise<ShaderProgram | null> {
    if (this._count || this.isDestroyed) return this._count
    if (this.gl.isContextLost()) {
      this.countFailed = true
      return null
    }
    if (!this.countInit) {
      let program: ShaderProgram
      try {
        program = countProgram(
          this.gl,
          assembleVertexShader(this.shaderData, '#define GEOGRAPHIC\n')
        )
      } catch (error) {
        this.countFailed = true
        console.error(
          `Failed to compile density count shader for projection "${this.shaderData.variantName}":`,
          error
        )
        throw error
      }
      this.pendingCount = program
      const pending = program
        .link()
        .then(() => {
          if (this.pendingCount === program) this.pendingCount = null
          if (this.isDestroyed) {
            program.destruct()
            return null
          }
          this._count = program
          this.countFailed = false
          onReady?.()
          return program
        })
        .catch(error => {
          if (this.pendingCount === program) this.pendingCount = null
          program.destruct()
          if (this.isDestroyed) return null
          this.countFailed = true
          console.error(
            `Failed to compile density count shader for projection "${this.shaderData.variantName}":`,
            error
          )
          throw error
        })
        .finally(() => {
          if (this.pendingCount === program) this.pendingCount = null
          if (this.countInit === pending) this.countInit = null
        })
      this.countInit = pending
    }
    return this.countInit
  }

  static async create(
    gl: WebGL2RenderingContext,
    shaderData: ProjectionShaderData,
    includeCount = false,
    isMultiGrid = false,
    isBlended = false
  ): Promise<GeographicPrograms> {
    // For the shaders that sample the velocity field.
    const field =
      isMultiGrid || isBlended
        ? (source: string) =>
            withGeographicFieldDefines(source, isMultiGrid, isBlended)
        : (source: string) => source
    const vertex = (body: string) =>
      new VertexShader(gl, assembleVertexShader(shaderData, body))

    const propagate = new ShaderProgram(
      gl,
      vertex(field(particleVertexBody)),
      new FragmentShader(gl, placeholderFragmentSource),
      ['v_new_particle_data', 'v_new_particle_age', 'v_new_particle_segment'],
      ATTRIBUTE_LOCATIONS.propagate
    )
    const render = new ShaderProgram(
      gl,
      vertex(renderVertexBody),
      new FragmentShader(gl, renderFragmentSource),
      undefined,
      ATTRIBUTE_LOCATIONS.render
    )
    const finalVertex = vertex(finalVertexBody)
    const final = new ShaderProgram(
      gl,
      finalVertex,
      new FragmentShader(gl, field(finalFragmentSource)),
      undefined,
      ATTRIBUTE_LOCATIONS.final
    )
    const magnitude = new ShaderProgram(
      gl,
      finalVertex,
      new FragmentShader(gl, field(magnitudeFragmentSource)),
      undefined,
      ATTRIBUTE_LOCATIONS.final
    )
    const count = includeCount
      ? countProgram(
          gl,
          assembleVertexShader(shaderData, '#define GEOGRAPHIC\n')
        )
      : null
    const perimeter = new ShaderProgram(
      gl,
      vertex(field(perimeterVertexBody)),
      new FragmentShader(gl, perimeterFragmentSource)
    )
    const programs = [
      propagate,
      render,
      final,
      magnitude,
      perimeter,
      ...(count ? [count] : [])
    ]
    const results = await Promise.allSettled(
      programs.map(program => program.link())
    )
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    )
    if (rejected) {
      programs.forEach(program => program.destruct())
      throw rejected.reason
    }
    return new GeographicPrograms(
      gl,
      shaderData,
      propagate,
      render,
      final,
      magnitude,
      perimeter,
      count
    )
  }

  destruct(): void {
    this.isDestroyed = true
    this.propagate.destruct()
    this.render.destruct()
    this.final.destruct()
    this.magnitude.destruct()
    this.pendingCount?.destruct()
    this.pendingCount = null
    this._count?.destruct()
    this._count = null
    this.perimeter.destruct()
  }
}

/**
 * Compiles projection-dependent shader programs once per projection variant.
 *
 * Linking is asynchronous: {@link get} returns null until the programs for a
 * variant are ready, so callers skip drawing instead of blocking the frame.
 */
export class ProjectionProgramCache<T extends { destruct(): void }> {
  private readonly programs = new Map<string, T>()
  private readonly pending = new Set<string>()
  private readonly failed = new Set<string>()
  private isDestroyed = false

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly create: (
      gl: WebGL2RenderingContext,
      shaderData: ProjectionShaderData
    ) => Promise<T>,
    private readonly onReady?: () => void
  ) {}

  get(shaderData: ProjectionShaderData): T | null {
    const name = this.keyOf(shaderData.variantName)
    const programs = this.programs.get(name)
    if (programs) return programs
    if (!this.pending.has(name) && !this.failed.has(name)) {
      // Errors are logged in compile; a failed variant is not retried.
      this.compile(shaderData).catch(() => {})
    }
    return null
  }

  /** Returns the compiled programs for a variant if cached, without compiling. */
  peek(variantName: string): T | null {
    return this.programs.get(this.keyOf(variantName)) ?? null
  }

  /** Cache key of a projection variant; subclasses can add variants to it. */
  protected keyOf(variantName: string): string {
    return variantName
  }

  protected cachedPrograms(): IterableIterator<T> {
    return this.programs.values()
  }

  /** Compiles the programs for a variant, and resolves when they are ready. */
  async prepare(shaderData: ProjectionShaderData): Promise<void> {
    if (this.programs.has(this.keyOf(shaderData.variantName))) return
    await this.compile(shaderData)
  }

  destruct(): void {
    this.isDestroyed = true
    this.programs.forEach(programs => programs.destruct())
    this.programs.clear()
  }

  private async compile(shaderData: ProjectionShaderData): Promise<void> {
    const name = this.keyOf(shaderData.variantName)
    this.pending.add(name)
    try {
      const programs = await this.create(this.gl, shaderData)
      if (this.isDestroyed) {
        programs.destruct()
        return
      }
      this.programs.set(name, programs)
      this.onReady?.()
    } catch (error) {
      this.failed.add(name)
      console.error(
        `Failed to compile geographic shaders for projection "${name}":`,
        error
      )
      throw error
    } finally {
      this.pending.delete(name)
    }
  }
}

/**
 * Compiles the geographic streamline programs once per projection variant and
 * kind of field.
 */
export class GeographicProgramCache extends ProjectionProgramCache<GeographicPrograms> {
  private readonly shouldIncludeCount: () => boolean
  private readonly notifyReady?: () => void
  /**
   * Whether to use the programs for multi-grid fields, which take longer to
   * compile, instead of those for a regular grid.
   */
  isMultiGrid = false
  /** Whether to use the programs for GPU time interpolation between two fields. */
  isBlended = false

  constructor(
    gl: WebGL2RenderingContext,
    shouldIncludeCount: () => boolean = () => false,
    onReady?: () => void
  ) {
    super(
      gl,
      (ctx, shaderData) =>
        GeographicPrograms.create(
          ctx,
          shaderData,
          shouldIncludeCount(),
          this.isMultiGrid,
          this.isBlended
        ),
      onReady
    )
    this.shouldIncludeCount = shouldIncludeCount
    this.notifyReady = onReady
  }

  protected override keyOf(variantName: string): string {
    let key = variantName
    if (this.isMultiGrid) key += '|multi-grid'
    if (this.isBlended) key += '|blended'
    return key
  }

  override async prepare(shaderData: ProjectionShaderData): Promise<void> {
    await super.prepare(shaderData)
    if (this.shouldIncludeCount()) {
      await this.ensureCount(shaderData.variantName)
    }
  }

  /**
   * Compiles the density count program for the active projection variant (or
   * all already-cached variants when no variant is specified).
   */
  async ensureCount(variantName?: string): Promise<void> {
    if (variantName !== undefined) {
      const programs = this.peek(variantName)
      if (programs) await programs.ensureCount(this.notifyReady)
      return
    }
    await Promise.all(
      [...this.cachedPrograms()].map(programs =>
        programs.ensureCount(this.notifyReady)
      )
    )
  }
}

const projectionScratch = new Float32Array(16)

function matrix(program: ShaderProgram, name: string, value: ArrayLike<number>) {
  const gl = program.gl
  const location = program.findUniformLocation(name)
  if (location) {
    projectionScratch.set(value)
    gl.uniformMatrix4fv(location, false, projectionScratch)
  }
}
function vec4(program: ShaderProgram, name: string, value: ArrayLike<number>) {
  const gl = program.gl
  const location = program.findUniformLocation(name)
  if (location) {
    gl.uniform4f(
      location,
      value[0] as number,
      value[1] as number,
      value[2] as number,
      value[3] as number
    )
  }
}

/** Sets the `u_projection_*` uniforms that the prelude declares. */
export function setProjectionUniforms(
  program: ShaderProgram,
  data: ProjectionUniformData
): void {
  const gl = program.gl
  matrix(program, 'u_projection_matrix', data.mainMatrix)
  matrix(program, 'u_projection_fallback_matrix', data.fallbackMatrix)
  vec4(program, 'u_projection_tile_mercator_coords', data.tileMercatorCoords)
  vec4(program, 'u_projection_clipping_plane', data.clippingPlane)
  const transition = program.findUniformLocation('u_projection_transition')
  if (transition) gl.uniform1f(transition, data.projectionTransition)
}
