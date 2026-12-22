import {
  RegularVelocityChunk,
  type RegularGrid
} from '@/geographic/regular-velocity-chunk'
import type { SpawnTable } from '@/geographic/visualiser'

/**
 * A global grid of `spacing` degrees with velocities from a function of lon
 * and lat in degrees.
 */
export function globalField(
  f: (lon: number, lat: number) => [number, number],
  spacing = 1
): RegularVelocityChunk {
  const nx = Math.round(360 / spacing)
  const ny = Math.round(180 / spacing) + 1
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx,
    ny,
    x0: -180 + spacing / 2,
    y0: 90,
    dx: spacing,
    dy: -spacing
  }
  const u = new Float32Array(nx * ny)
  const v = new Float32Array(nx * ny)
  for (let row = 0; row < ny; row++) {
    for (let column = 0; column < nx; column++) {
      const [ui, vi] = f(grid.x0 + column * spacing, grid.y0 - row * spacing)
      u[row * nx + column] = ui
      v[row * nx + column] = vi
    }
  }
  return RegularVelocityChunk.fromComponents(grid, u, v)
}

/**
 * The spawn table for a view of Mercator x from `west` to `east` and the whole
 * y range, such as a view whose matrix maps the Mercator world to clip space.
 */
export function worldSpawnTable(size = 16, west = 0, east = 1): SpawnTable {
  const data = new Float32Array(4 * size * size)
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const x = west + ((east - west) * (column + 0.5)) / size
      const y = (row + 0.5) / size
      const lon = (x - 0.5) * 2 * Math.PI
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))
      data.set(
        [
          Math.cos(lat) * Math.cos(lon),
          Math.cos(lat) * Math.sin(lon),
          Math.sin(lat),
          1
        ],
        4 * (row * size + column)
      )
    }
  }
  return { width: size, height: size, data }
}
