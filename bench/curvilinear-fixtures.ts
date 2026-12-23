import {
  CurvilinearGrid,
  CurvilinearVelocityField
} from '@/geographic/curvilinear-velocity-field'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'

export interface Coordinates {
  nx: number
  ny: number
  lon: Float32Array
  lat: Float32Array
}

/**
 * Coordinates shaped like SWAN Kuststrook's: 991 × 310 cells that shrink about
 * 80-fold towards the coast, curved grid lines, and `missing` of the cells
 * without coordinates, in bands with ragged edges.
 */
export function coastalCoordinates(
  nx = 991,
  ny = 310,
  missing = 0.57
): Coordinates {
  const lon = new Float32Array(nx * ny)
  const lat = new Float32Array(nx * ny)
  const spread = (i: number, n: number) =>
    (Math.exp((4.4 * i) / (n - 1)) - 1) / (Math.exp(4.4) - 1)
  for (let row = 0; row < ny; row++) {
    for (let column = 0; column < nx; column++) {
      const i = row * nx + column
      const phase = column / nx + 0.04 * Math.sin(row / 7)
      if ((phase * 6) % 1 < missing) {
        lon[i] = lat[i] = Number.NaN
        continue
      }
      const s = column / (nx - 1)
      const t = spread(row, ny)
      lon[i] = 2 + 4 * s + 0.6 * t
      lat[i] = 51 + 2 * t + 0.5 * Math.sin(2.5 * s)
    }
  }
  return { nx, ny, lon, lat }
}

/** A turned grid of equal cells. */
export function evenCoordinates(nx: number, ny: number): Coordinates {
  const lon = new Float32Array(nx * ny)
  const lat = new Float32Array(nx * ny)
  for (let i = 0; i < nx * ny; i++) {
    const column = i % nx
    const row = Math.floor(i / nx)
    lon[i] = 3 + column * 0.0087 + row * 0.005
    lat[i] = 52 - column * 0.005 + row * 0.0087
  }
  return { nx, ny, lon, lat }
}

export function curvilinearField(
  coordinates: Coordinates,
  lookupSize?: number
): CurvilinearVelocityField {
  const { nx, ny, lon, lat } = coordinates
  const u = new Float32Array(nx * ny)
  const v = new Float32Array(nx * ny)
  for (let i = 0; i < u.length; i++) {
    u[i] = 5 + 3 * Math.sin((i % nx) / 40)
    v[i] = 4 * Math.cos(Math.floor(i / nx) / 30)
  }
  const options = lookupSize === undefined ? {} : { lookupSize }
  return new CurvilinearVelocityField(
    new CurvilinearGrid(nx, ny, lon, lat, options),
    u,
    v
  )
}

/** Longitude and latitude bounds of {@link oceanField}: west, east, south, north. */
export const OCEAN = [-8, 12, 46, 58] as const

/** A coarse regular model around the coastal one, as DCSM is. */
export function oceanField(): RegularVelocityChunk {
  const nx = 400
  const ny = 360
  const size = nx * ny
  return RegularVelocityChunk.fromComponents(
    {
      crs: 'EPSG:4326',
      nx,
      ny,
      x0: OCEAN[0] + 0.025,
      y0: OCEAN[2] + 1 / 60,
      dx: 0.05,
      dy: 1 / 30
    },
    Float32Array.from({ length: size }, (_, i) => 6 + Math.sin(i / 90)),
    Float32Array.from({ length: size }, (_, i) => 3 * Math.cos(i / 70))
  )
}
