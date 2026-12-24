import {
  CurvilinearGrid,
  CurvilinearVelocityField
} from '@/geographic/curvilinear-velocity-field'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'
import type { GeographicView } from '@/geographic/visualiser'
import { WIDTH, mercatorShaderData } from './utils'

export type Box = readonly [number, number, number, number]

/** A Mercator view of a box in degrees: `[west, east, south, north]`. */
export function viewOf([west, east, south, north]: Box): GeographicView {
  const mercatorY = (lat: number) =>
    0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)
  const x0 = west / 360 + 0.5
  const x1 = east / 360 + 0.5
  const y0 = mercatorY(north)
  const y1 = mercatorY(south)
  const sx = 2 / (x1 - x0)
  const sy = -2 / (y1 - y0)
  const matrix = [
    sx, 0, 0, 0,
    0, sy, 0, 0,
    0, 0, 1, 0,
    -1 - x0 * sx, 1 - y0 * sy, 0, 1
  ]
  const size = 32
  const data = new Float32Array(4 * size * size)
  for (let i = 0; i < size * size; i++) {
    const x = x0 + ((x1 - x0) * ((i % size) + 0.5)) / size
    const y = y0 + ((y1 - y0) * (Math.floor(i / size) + 0.5)) / size
    const lon = (x - 0.5) * 2 * Math.PI
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))
    data.set(
      [
        Math.cos(lat) * Math.cos(lon),
        Math.cos(lat) * Math.sin(lon),
        Math.sin(lat),
        1
      ],
      4 * i
    )
  }
  return {
    shaderData: mercatorShaderData,
    projectionData: {
      mainMatrix: matrix,
      fallbackMatrix: matrix,
      tileMercatorCoords: [0, 0, 1, 1],
      clippingPlane: [0, 0, 0, 0],
      projectionTransition: 0
    },
    metresPerPixel: ((x1 - x0) * 40_075_017 * 0.6) / WIDTH,
    spawnTable: { width: size, height: size, data },
    worldCopies: [0, 0],
    cameraChanged: false
  }
}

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
