import type { ShaderProgram } from './shader-program'

/**
 * Compiles a shader for fields of several or curvilinear grids. Without this,
 * it only samples the regular grid of `u_velocity_values`; see
 * `streamline_field.glsl`.
 *
 * @param source shader source; its `#version` line, if any, stays first.
 */
export function withMultiGridField(source: string): string {
  const define = '#define MULTI_GRID_FIELD\n'
  return source.startsWith('#version')
    ? source.replace('\n', `\n${define}`)
    : define + source
}

/**
 * A program in two variants: for a regular grid, and for multi-grid fields.
 *
 * The multi-grid variant takes much longer to compile and few applications need
 * it, so it is compiled when first asked for.
 */
export class FieldProgram {
  private multiGrid: ShaderProgram | null = null
  private isMultiGridLinked = false
  private pending: Promise<void> | null = null
  private isDestroyed = false

  constructor(
    private readonly regular: ShaderProgram,
    private readonly createMultiGrid: () => ShaderProgram
  ) {}

  /** Returns a variant, or null while the multi-grid one is not linked. */
  get(isMultiGrid: boolean): ShaderProgram | null {
    if (!isMultiGrid) return this.regular
    return this.isMultiGridLinked ? this.multiGrid : null
  }

  /** Links a variant; concurrent and later calls share one compilation. */
  link(isMultiGrid: boolean): Promise<void> {
    if (!isMultiGrid) return this.regular.link()
    this.pending ??= this.linkMultiGrid()
    return this.pending
  }

  destruct(): void {
    this.isDestroyed = true
    this.regular.destruct()
    this.multiGrid?.destruct()
    this.multiGrid = null
    this.isMultiGridLinked = false
  }

  private async linkMultiGrid(): Promise<void> {
    const program = this.createMultiGrid()
    this.multiGrid = program
    try {
      await program.link()
    } catch (error) {
      program.destruct()
      // Cancelled, not failed.
      if (this.isDestroyed) return
      this.multiGrid = null
      throw error
    }
    this.isMultiGridLinked = true
  }
}
