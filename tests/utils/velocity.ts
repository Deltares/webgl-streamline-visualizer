import type { RegularGrid } from '@/geographic/regular-velocity-chunk'
import { VelocityImage } from '@/utils/velocity-image'

export function createVelocityImage(
  width: number,
  height: number
): VelocityImage {
  const data = new Uint8Array(width * height * 4).fill(128)

  return new VelocityImage(data, width, height, -1, -1, 2, 2)
}

export function createConstantVelocityImage(
  width: number,
  height: number,
  u: number,
  v: number
): VelocityImage {
  const count = width * height

  return VelocityImage.fromComponents(
    new Float32Array(count).fill(u),
    new Float32Array(count).fill(v),
    width,
    height
  )
}

export function createVelocityImageFromFunction(
  width: number,
  height: number,
  velocity: (x: number, y: number) => [u: number, v: number]
): VelocityImage {
  const count = width * height

  const u = new Float32Array(count)
  const v = new Float32Array(count)

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x
      const [vx, vy] = velocity(x, y)

      u[index] = vx
      v[index] = vy
    }
  }

  return VelocityImage.fromComponents(u, v, width, height)
}

export function buildField(
  grid: RegularGrid,
  f: (column: number, row: number) => [number, number] | null
): { u: Float32Array; v: Float32Array } {
  const u = new Float32Array(grid.nx * grid.ny)
  const v = new Float32Array(grid.nx * grid.ny)
  for (let row = 0; row < grid.ny; row++) {
    for (let column = 0; column < grid.nx; column++) {
      const value = f(column, row)
      u[row * grid.nx + column] = value?.[0] ?? Number.NaN
      v[row * grid.nx + column] = value?.[1] ?? Number.NaN
    }
  }
  return { u, v }
}
