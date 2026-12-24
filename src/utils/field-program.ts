import type { ShaderProgram } from './shader-program'
export { blendCoverageChanged, clampVelocityBlend } from '../render/planar-blend'

/** Inserts `#define <name>` after `#version` if present, or at the top. */
export function withDefine(source: string, name: string): string {
  const define = `#define ${name}\n`
  return source.startsWith('#version')
    ? source.replace('\n', `\n${define}`)
    : define + source
}

/**
 * Compiles a shader for fields of several or curvilinear grids. Without this,
 * it only samples the regular grid of `u_velocity_values`; see
 * `streamline_field.glsl`.
 *
 * @param source shader source; its `#version` line, if any, stays first.
 */
export function withMultiGridField(source: string): string {
  return withDefine(source, 'MULTI_GRID_FIELD')
}

function variantKey(isMultiGrid: boolean, isBlended: boolean): number {
  return (isMultiGrid ? 1 : 0) | (isBlended ? 2 : 0)
}

/**
 * A program in up to four variants: regular vs multi-grid, single vs blended.
 *
 * The default variant (regular, single) is linked up front; the others are
 * compiled lazily when first asked for.
 */
export class FieldProgram {
  private readonly regular: ShaderProgram
  private readonly variants = new Map<number, ShaderProgram>()
  private readonly linked = new Set<number>()
  private readonly pending = new Map<number, Promise<void>>()
  private isDestroyed = false

  constructor(
    private readonly createVariant: (
      isMultiGrid: boolean,
      isBlended: boolean
    ) => ShaderProgram
  ) {
    this.regular = createVariant(false, false)
    this.variants.set(0, this.regular)
  }

  /** Returns a variant, or null while an on-demand variant is not linked. */
  get(isMultiGrid: boolean, isBlended = false): ShaderProgram | null {
    const key = variantKey(isMultiGrid, isBlended)
    if (key === 0) return this.regular
    return this.linked.has(key) ? (this.variants.get(key) ?? null) : null
  }

  /** Links a variant; concurrent and later calls share one compilation. */
  link(isMultiGrid: boolean, isBlended = false): Promise<void> {
    const key = variantKey(isMultiGrid, isBlended)
    if (key === 0) return this.regular.link()
    if (this.linked.has(key)) return Promise.resolve()
    let task = this.pending.get(key)
    if (!task) {
      task = this.linkVariant(key, isMultiGrid, isBlended)
      this.pending.set(key, task)
    }
    return task
  }

  destruct(): void {
    this.isDestroyed = true
    for (const program of this.variants.values()) {
      program.destruct()
    }
    this.variants.clear()
    this.linked.clear()
    this.pending.clear()
  }

  private async linkVariant(
    key: number,
    isMultiGrid: boolean,
    isBlended: boolean
  ): Promise<void> {
    const program = this.createVariant(isMultiGrid, isBlended)
    this.variants.set(key, program)
    try {
      await program.link()
    } catch (error) {
      program.destruct()
      if (this.variants.get(key) === program) this.variants.delete(key)
      this.pending.delete(key)
      // Cancelled, not failed.
      if (this.isDestroyed) return
      throw error
    }
    this.linked.add(key)
  }
}
