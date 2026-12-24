import type { ShaderProgram } from '../utils/shader-program'
import { bindTexture } from '../utils/shader-program'
import type {
  CurvilinearLookupBuilder,
  CurvilinearGridTextures
} from './curvilinear-lookup'
import { CurvilinearVelocityField } from './curvilinear-velocity-field'
import type { CurvilinearGrid } from './curvilinear-velocity-field'
import {
  RegularVelocityChunk,
  resolveVelocityFieldMetadata,
  type GeographicVelocityField,
  type VelocityFieldMetadata
} from './regular-velocity-chunk'

/** A field that covers one grid. */
export type SingleVelocityField =
  RegularVelocityChunk | CurvilinearVelocityField

/** The fields that a nested field can hold; see `sample_field.glsl`. */
export const MAX_NESTED_FIELDS = 2

/**
 * Several fields in priority order: sampling tries the first, and falls back to
 * the next where the first is missing, which includes outside its grid.
 *
 * For a finer model nested in a coarser one, such as SWAN Kuststrook in DCSM.
 */
export class NestedVelocityField {
  readonly fields: readonly SingleVelocityField[]

  /** @param fields the fields, highest priority first. */
  constructor(fields: readonly SingleVelocityField[]) {
    if (fields.length < 1 || fields.length > MAX_NESTED_FIELDS) {
      throw new Error(
        `A nested field holds 1 to ${MAX_NESTED_FIELDS} fields, got ${fields.length}.`
      )
    }
    this.fields = [...fields]
  }

  /**
   * Samples the velocity at a position.
   *
   * @param lon longitude in degrees.
   * @param lat latitude in degrees.
   * @returns `[u, v]` of the first field that has a value, or null if none has.
   */
  sample(lon: number, lat: number): [number, number] | null {
    for (const field of this.fields) {
      const velocity = field.sample(lon, lat)
      if (velocity !== null) return velocity
    }
    return null
  }

  /** Largest absolute u and v of all fields. */
  maxVelocity(): [number, number] {
    let uMax = 0
    let vMax = 0
    for (const field of this.fields) {
      const [u, v] = field.maxVelocity()
      uMax = Math.max(uMax, u)
      vMax = Math.max(vMax, v)
    }
    return [uMax, vMax]
  }
}

/** A velocity field in geographic mode. */
export type VelocityField = SingleVelocityField | NestedVelocityField

export type StreamlineVelocityField = GeographicVelocityField | VelocityField

export function isMultiGridField(
  field: StreamlineVelocityField
): field is NestedVelocityField | CurvilinearVelocityField {
  return field instanceof NestedVelocityField || field instanceof CurvilinearVelocityField
}

// Must match the constants in sample_field.glsl.
const GLSL_KIND = { regular: 0, curvilinear: 1 } as const

type SingleFieldEntry = SingleVelocityField | GeographicVelocityField

interface Slot {
  field: SingleFieldEntry
  meta: VelocityFieldMetadata | null
  values: WebGLTexture
  ownsValues: boolean
}

function expandField(field: StreamlineVelocityField): readonly SingleFieldEntry[] {
  return field instanceof NestedVelocityField ? field.fields : [field]
}

/**
 * Holds a field's textures on the GPU, and binds them for `sample_field.glsl`.
 *
 * Values are uploaded when a field is set and reused by object identity when
 * scrubbing across forecast intervals. A curvilinear grid's lookup textures are
 * built once, in {@link prepare}, and kept for as long as the active field(s)
 * use the same grid, so changing lead times costs at most one value upload.
 */
export class VelocityFieldTextures {
  private slots: Slot[] = []
  private slotsTo: Slot[] = []
  private readonly gridTextures = new Map<
    CurvilinearGrid,
    CurvilinearGridTextures
  >()

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly lookupBuilder: CurvilinearLookupBuilder
  ) {}

  get firstTexture(): WebGLTexture {
    return this.slots[0]!.values
  }

  clear(): void {
    const gl = this.gl
    const deleted = new Set<WebGLTexture>()
    for (const slot of [...this.slots, ...this.slotsTo]) {
      if (slot.ownsValues && !deleted.has(slot.values)) {
        gl.deleteTexture(slot.values)
        deleted.add(slot.values)
      }
    }
    this.slots = []
    this.slotsTo = []
    this.gridTextures.forEach(textures => {
      gl.deleteTexture(textures.corners)
      gl.deleteTexture(textures.lookup)
    })
    this.gridTextures.clear()
  }

  /** Uploads a single field's values. If this throws, the previous field stays. */
  setField(field: StreamlineVelocityField): void {
    this.updateSlots(expandField(field), [], false)
  }

  /**
   * Uploads values for a blended pair of fields, reusing textures for any
   * constituent field already on the GPU (e.g. when shifting `[t0, t1]` to
   * `[t1, t2]`). Multi-grid pairs must have matching slot counts and share the
   * same `CurvilinearGrid` in each curvilinear slot. If this throws, the
   * previous fields stay.
   */
  setFields(
    from: StreamlineVelocityField,
    to: StreamlineVelocityField
  ): void {
    const fromFields = expandField(from)
    const toFields = expandField(to)
    if (fromFields.length !== toFields.length) {
      throw new Error(
        `Blended multi-grid fields must have the same number of slots (${fromFields.length} vs ${toFields.length}).`
      )
    }
    for (let i = 0; i < fromFields.length; i++) {
      const gFrom = curvilinearGridOf(fromFields[i]!)
      const gTo = curvilinearGridOf(toFields[i]!)
      if (gFrom !== gTo) {
        throw new Error(
          'Blended curvilinear and nested fields must share the same CurvilinearGrid per slot.'
        )
      }
    }
    this.updateSlots(fromFields, toFields, true)
  }

  private updateSlots(
    fromFields: readonly SingleFieldEntry[],
    toFields: readonly SingleFieldEntry[],
    reuseExisting: boolean
  ): void {
    const allFields = [...fromFields, ...toFields]
    const resolvedMeta = this.resolveSlotMetadata(allFields)
    const existing = reuseExisting
      ? indexReusableSlots(this.slots, this.slotsTo)
      : new Map<SingleFieldEntry, Slot>()
    const nextFieldSet = new Set<SingleFieldEntry>(allFields)
    const spareTextures = this.collectSpareTextures(nextFieldSet)

    const newlyCreated: WebGLTexture[] = []
    let nextFrom: Slot[]
    let nextTo: Slot[]
    try {
      nextFrom = fromFields.map(single =>
        this.buildFieldSlot(
          single,
          existing,
          resolvedMeta,
          spareTextures,
          newlyCreated
        )
      )
      nextTo = toFields.map(single =>
        this.buildFieldSlot(
          single,
          existing,
          resolvedMeta,
          spareTextures,
          newlyCreated
        )
      )
    } catch (error) {
      for (const tex of newlyCreated) this.gl.deleteTexture(tex)
      throw error
    }

    this.deleteUnretainedSlots(nextFrom, nextTo)
    this.slots = nextFrom
    this.slotsTo = nextTo
    this.pruneUnusedGrids(allFields)
  }

  private collectSpareTextures(
    nextFieldSet: ReadonlySet<SingleFieldEntry>
  ): WebGLTexture[] {
    const spares: WebGLTexture[] = []
    const seen = new Set<WebGLTexture>()
    for (const slot of [...this.slots, ...this.slotsTo]) {
      if (
        slot.ownsValues &&
        !nextFieldSet.has(slot.field) &&
        !seen.has(slot.values)
      ) {
        seen.add(slot.values)
        spares.push(slot.values)
      }
    }
    return spares
  }

  private resolveSlotMetadata(
    fields: readonly SingleFieldEntry[]
  ): Map<SingleFieldEntry, VelocityFieldMetadata | null> {
    const resolvedMeta = new Map<SingleFieldEntry, VelocityFieldMetadata | null>()
    for (const single of fields) {
      const grid = curvilinearGridOf(single)
      if (grid) {
        this.lookupBuilder.checkSize(grid)
        resolvedMeta.set(single, null)
      } else {
        resolvedMeta.set(
          single,
          resolveVelocityFieldMetadata(single as GeographicVelocityField)
        )
      }
    }
    return resolvedMeta
  }

  private buildFieldSlot(
    single: SingleFieldEntry,
    existing: Map<SingleFieldEntry, Slot>,
    resolvedMeta: ReadonlyMap<SingleFieldEntry, VelocityFieldMetadata | null>,
    spareTextures: WebGLTexture[],
    newlyCreated: WebGLTexture[]
  ): Slot {
    const reused = existing.get(single)
    if (reused) return reused
    if (
      single instanceof CurvilinearVelocityField ||
      single instanceof RegularVelocityChunk
    ) {
      const previous = spareTextures.pop() ?? null
      const values = single.createTexture(this.gl, previous)
      if (previous && values !== previous) spareTextures.push(previous)
      if (values !== previous) newlyCreated.push(values)
      const slot: Slot = {
        field: single,
        meta: resolvedMeta.get(single) ?? null,
        values,
        ownsValues: true
      }
      existing.set(single, slot)
      return slot
    }
    return {
      field: single,
      meta: resolvedMeta.get(single)!,
      values: single.texture,
      ownsValues: false
    }
  }

  private deleteUnretainedSlots(
    nextFrom: readonly Slot[],
    nextTo: readonly Slot[]
  ): void {
    const retained = new Set<WebGLTexture>(
      [...nextFrom, ...nextTo].map(slot => slot.values)
    )
    const deleted = new Set<WebGLTexture>()
    for (const slot of [...this.slots, ...this.slotsTo]) {
      if (
        slot.ownsValues &&
        !retained.has(slot.values) &&
        !deleted.has(slot.values)
      ) {
        this.gl.deleteTexture(slot.values)
        deleted.add(slot.values)
      }
    }
  }

  private pruneUnusedGrids(fields: readonly SingleFieldEntry[]): void {
    const grids = new Set(fields.map(curvilinearGridOf))
    for (const [grid, textures] of this.gridTextures) {
      if (grids.has(grid)) continue
      this.gl.deleteTexture(textures.corners)
      this.gl.deleteTexture(textures.lookup)
      this.gridTextures.delete(grid)
    }
  }

  /**
   * Builds the textures of new curvilinear grids. This changes GL state, so
   * call it within a frame.
   */
  prepare(): void {
    for (const { field } of [...this.slots, ...this.slotsTo]) {
      const grid = curvilinearGridOf(field)
      if (grid && !this.gridTextures.has(grid)) {
        this.gridTextures.set(grid, this.lookupBuilder.build(grid))
      }
    }
  }

  /**
   * Binds the textures and sets the uniforms of `sample_field.glsl`.
   *
   * @param program linked and currently used program.
   * @param firstUnit first sequential texture unit.
   * @param blend optional blend factor in `[0, 1]` when blended.
   */
  bind(program: ShaderProgram, firstUnit: number, blend = 0): void {
    const gl = program.gl
    let unit = firstUnit
    const nextUnit = () => unit++

    const countLoc = program.findUniformLocation('u_field_count')
    if (countLoc) gl.uniform1i(countLoc, this.slots.length)

    this.slots.forEach(({ field, meta, values }, index) => {
      const name = `u_field_${index}`
      const kindLoc = program.findUniformLocation(`${name}.kind`)
      if (kindLoc) {
        gl.uniform1i(
          kindLoc,
          field instanceof CurvilinearVelocityField
            ? GLSL_KIND.curvilinear
            : GLSL_KIND.regular
        )
      }
      if (program.findUniformLocation(`u_field_values_${index}`)) {
        bindTexture(program, `u_field_values_${index}`, nextUnit(), values)
      }
      if (!(field instanceof CurvilinearVelocityField)) {
        meta?.setUniforms(program, `${name}.regular`)
        return
      }
      const textures = this.gridTextures.get(field.grid)
      if (!textures) {
        throw new Error('Prepare the velocity field before binding it.')
      }
      if (program.findUniformLocation(`u_field_lookup_${index}`)) {
        bindTexture(
          program,
          `u_field_lookup_${index}`,
          nextUnit(),
          textures.lookup
        )
      }
      // A shader that only samples coarsely does not use the corners.
      if (program.findUniformLocation(`u_field_corners_${index}`)) {
        bindTexture(
          program,
          `u_field_corners_${index}`,
          nextUnit(),
          textures.corners
        )
      }
      setCurvilinearUniforms(program, `${name}.curvilinear`, textures)
    })

    if (this.slotsTo.length > 0) {
      const blendLoc = program.findUniformLocation('u_velocity_blend')
      if (blendLoc) gl.uniform1f(blendLoc, blend)
      this.slotsTo.forEach(({ field, meta, values }, index) => {
        if (program.findUniformLocation(`u_field_to_values_${index}`)) {
          bindTexture(program, `u_field_to_values_${index}`, nextUnit(), values)
        }
        if (!(field instanceof CurvilinearVelocityField)) {
          meta?.setUniforms(program, `u_field_to_reg_${index}`)
        }
      })
    }
  }

  destruct(): void {
    this.clear()
    this.lookupBuilder.destruct()
  }
}

/** Sets a `CurvilinearGrid` uniform struct (see `sample_curvilinear.glsl`). */
function setCurvilinearUniforms(
  program: ShaderProgram,
  name: string,
  textures: CurvilinearGridTextures
): void {
  const gl = program.gl
  const { grid, lookupOrigin, lookupScale } = textures
  const set = (
    member: string,
    apply: (location: WebGLUniformLocation) => void
  ) => {
    const location = program.findUniformLocation(`${name}.${member}`)
    if (location) apply(location)
  }
  set('size', location => gl.uniform2i(location, grid.nx, grid.ny))
  set('origin', location => gl.uniform2f(location, grid.west, grid.south))
  set('extent', location =>
    gl.uniform2f(location, grid.east - grid.west, grid.north - grid.south)
  )
  set('lookup_origin', location => gl.uniform2f(location, ...lookupOrigin))
  set('lookup_scale', location => gl.uniform2f(location, ...lookupScale))
  set('lookup_size', location =>
    gl.uniform2i(location, grid.lookupSize, grid.lookupSize)
  )
}

function curvilinearGridOf(field: SingleFieldEntry): CurvilinearGrid | null {
  return field instanceof CurvilinearVelocityField ? field.grid : null
}

function indexReusableSlots(
  slots: readonly Slot[],
  slotsTo: readonly Slot[]
): Map<SingleFieldEntry, Slot> {
  const existing = new Map<SingleFieldEntry, Slot>()
  for (const slot of [...slots, ...slotsTo]) {
    if (
      slot.field instanceof RegularVelocityChunk ||
      slot.field instanceof CurvilinearVelocityField
    ) {
      existing.set(slot.field, slot)
    }
  }
  return existing
}
