// GPU time interpolation benchmarks: single-field vs blended renderFrame and
// CPU-blend + upload vs GPU uniform-only time-slider scrubbing.
// Run with `npm run bench -- --filter time-interpolation`.
import { test } from 'vite-plus/test'
import {
  CurvilinearVelocityField,
  type CurvilinearGrid
} from '@/geographic/curvilinear-velocity-field'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import { VelocityImage } from '@/utils/velocity-image'
import { StreamlineVisualiser } from '@/visualiser'
import { coastalCoordinates, curvilinearField } from './curvilinear-fixtures'
import {
  DT,
  HEIGHT,
  WIDTH,
  createColormap,
  createContext,
  createOptions,
  globalLandField,
  measure,
  mercatorShaderData,
  report,
  vortexImage,
  worldProjection,
  worldSpawnTable
} from './utils'

const hasPlanarBlend = 'setVelocityImages' in StreamlineVisualiser.prototype
const hasGeoBlend =
  'setVelocityFields' in GeographicStreamlineVisualiser.prototype

function vortexComponents(
  width: number,
  height: number,
  phase: number
): { u: Float32Array; v: Float32Array } {
  const u = new Float32Array(width * height)
  const v = new Float32Array(width * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x / width - 0.5
      const dy = y / height - 0.5
      const i = y * width + x
      const missing = dx > 0.35 && dy > 0.35
      u[i] = missing ? Number.NaN : -dy * 2 + Math.sin(phase + x * 0.05) * 0.2
      v[i] = missing ? Number.NaN : dx * 2 + Math.cos(phase + y * 0.05) * 0.2
    }
  }
  return { u, v }
}

/** CPU-side linear blend matching what callers previously had to do per slider tick. */
function blendPlanarOnCpu(
  uA: Float32Array,
  vA: Float32Array,
  uB: Float32Array,
  vB: Float32Array,
  uOut: Float32Array,
  vOut: Float32Array,
  width: number,
  height: number,
  t: number
): VelocityImage {
  const s = 1 - t
  for (let i = 0; i < uOut.length; i++) {
    uOut[i] = s * uA[i]! + t * uB[i]!
    vOut[i] = s * vA[i]! + t * vB[i]!
  }
  return VelocityImage.fromComponents(uOut, vOut, width, height)
}

function landComponents(spacing: number, phase: number): {
  grid: RegularVelocityChunk['grid']
  u: Float32Array
  v: Float32Array
} {
  const base = globalLandField(spacing)
  const { nx, ny, x0, y0, dx, dy } = base.grid
  const u = new Float32Array(nx * ny)
  const v = new Float32Array(nx * ny)
  for (let row = 0; row < ny; row++) {
    const lat = y0 + row * dy
    for (let col = 0; col < nx; col++) {
      const lon = x0 + col * dx
      const land = Math.sin(lon * 0.05) * Math.cos(lat * 0.07) > 0.6
      const i = row * nx + col
      if (land) {
        u[i] = Number.NaN
        v[i] = Number.NaN
      } else {
        u[i] = 10 * Math.cos(((lat + phase * 10) * Math.PI) / 90)
        v[i] = 4 * Math.sin(((lon + phase * 15) * Math.PI) / 45)
      }
    }
  }
  return { grid: base.grid, u, v }
}

function coastViewOf(grid: CurvilinearGrid): GeographicView {
  const mercatorY = (lat: number) =>
    0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)
  const x0 = grid.west / 360 + 0.5
  const x1 = grid.east / 360 + 0.5
  const y0 = mercatorY(grid.north)
  const y1 = mercatorY(grid.south)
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

// =============================================================================
// 1. Planar single-field vs blended (t = 0.5) renderFrame
// =============================================================================

for (const numParticles of [10_000, 100_000, 500_000]) {
  const label = `${numParticles / 1_000}k`
  test.skipIf(!hasPlanarBlend)(
    `time-interpolation planar ${label} single vs blended`,
    async () => {
      const gl = createContext()
      const visualiser = new StreamlineVisualiser(
        gl,
        WIDTH,
        HEIGHT,
        numParticles,
        createOptions()
      )
      await visualiser.initialise(createColormap())
      const imgA = vortexImage(512, 288, 0)
      const imgB = vortexImage(512, 288, 1.5)
      visualiser.setVelocityImage(imgA, true)
      visualiser.start()

      report(
        `time-interp planar ${label} single | renderFrame`,
        measure(gl, () => visualiser.renderFrame(DT))
      )

      visualiser.setVelocityImages(imgA, imgB, 0.5, false)
      report(
        `time-interp planar ${label} blended t=0.5 | renderFrame`,
        measure(gl, () => visualiser.renderFrame(DT))
      )

      visualiser.destruct()
    }
  )
}

// =============================================================================
// 2. Planar time-slider scrubbing: CPU blend + upload vs GPU setVelocityBlend
// =============================================================================

for (const [w, h] of [
  [512, 288],
  [1920, 1080]
] as const) {
  test.skipIf(!hasPlanarBlend)(
    `time-interpolation planar scrub ${w}x${h}`,
    async () => {
      const gl = createContext()
      const visualiser = new StreamlineVisualiser(
        gl,
        WIDTH,
        HEIGHT,
        100_000,
        createOptions()
      )
      await visualiser.initialise(createColormap())
      const compA = vortexComponents(w, h, 0)
      const compB = vortexComponents(w, h, 1.5)
      const uOut = new Float32Array(w * h)
      const vOut = new Float32Array(w * h)
      const imgA = VelocityImage.fromComponents(compA.u, compA.v, w, h)
      const imgB = VelocityImage.fromComponents(compB.u, compB.v, w, h)
      visualiser.setVelocityImage(imgA, true)
      visualiser.start()

      report(
        `time-interp planar scrub ${w}x${h} CPU blend+upload + renderFrame`,
        measure(gl, i => {
          const t = ((i % 20) + 1) / 21
          const blended = blendPlanarOnCpu(
            compA.u,
            compA.v,
            compB.u,
            compB.v,
            uOut,
            vOut,
            w,
            h,
            t
          )
          visualiser.setVelocityImage(blended, false)
          visualiser.renderFrame(DT)
        })
      )

      visualiser.setVelocityImages(imgA, imgB, 0.5, false)
      report(
        `time-interp planar scrub ${w}x${h} GPU setVelocityBlend + renderFrame`,
        measure(gl, i => {
          const t = ((i % 20) + 1) / 21
          visualiser.setVelocityBlend(t)
          visualiser.renderFrame(DT)
        })
      )

      visualiser.destruct()
    }
  )
}

// =============================================================================
// 3. Geographic regular: single vs blended + CPU vs GPU scrubbing
// =============================================================================

test.skipIf(!hasGeoBlend)(
  'time-interpolation geographic regular single vs blended and scrub',
  async () => {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      100_000,
      createOptions({ speedExponent: 1, speedFactor: 0.0418 })
    )
    await visualiser.initialise(createColormap())
    const compA = landComponents(0.5, 0)
    const compB = landComponents(0.5, 1)
    const fieldA = RegularVelocityChunk.fromComponents(
      compA.grid,
      compA.u,
      compA.v
    )
    const fieldB = RegularVelocityChunk.fromComponents(
      compB.grid,
      compB.u,
      compB.v
    )
    const uOut = new Float32Array(compA.u.length)
    const vOut = new Float32Array(compA.v.length)

    visualiser.setVelocityField(fieldA, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const spawnTable = worldSpawnTable(32)
    const view = (cameraChanged: boolean, offset = 0): GeographicView => ({
      shaderData: mercatorShaderData,
      projectionData: worldProjection(offset),
      metresPerPixel: 20_000,
      spawnTable,
      worldCopies: [0, 0],
      cameraChanged
    })
    const still = view(false)

    report(
      'time-interp geo regular 100k single | static camera',
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k single | moving camera',
      measure(gl, i => {
        visualiser.setView(view(true, (i % 50) * 0.001))
        visualiser.renderFrame(DT)
      })
    )

    // CPU blend + upload scrubbing (static & moving camera)
    report(
      'time-interp geo regular 100k scrub CPU blend+upload | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        const s = 1 - t
        for (let k = 0; k < uOut.length; k++) {
          uOut[k] = s * compA.u[k]! + t * compB.u[k]!
          vOut[k] = s * compA.v[k]! + t * compB.v[k]!
        }
        visualiser.setVelocityField(
          RegularVelocityChunk.fromComponents(compA.grid, uOut, vOut),
          false
        )
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k scrub CPU blend+upload | moving camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        const s = 1 - t
        for (let k = 0; k < uOut.length; k++) {
          uOut[k] = s * compA.u[k]! + t * compB.u[k]!
          vOut[k] = s * compA.v[k]! + t * compB.v[k]!
        }
        visualiser.setVelocityField(
          RegularVelocityChunk.fromComponents(compA.grid, uOut, vOut),
          false
        )
        visualiser.setView(view(true, (i % 50) * 0.001))
        visualiser.renderFrame(DT)
      })
    )

    // GPU blended steady t=0.5 (static & moving camera)
    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    report(
      'time-interp geo regular 100k blended t=0.5 | static camera',
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k blended t=0.5 | moving camera',
      measure(gl, i => {
        visualiser.setView(view(true, (i % 50) * 0.001))
        visualiser.renderFrame(DT)
      })
    )

    // GPU uniform-only scrubbing (draws directly while blend changes, then caches once steady)
    report(
      'time-interp geo regular 100k scrub GPU setVelocityBlend | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        visualiser.setVelocityBlend(t)
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k scrub GPU setVelocityBlend | moving camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        visualiser.setVelocityBlend(t)
        visualiser.setView(view(true, (i % 50) * 0.001))
        visualiser.renderFrame(DT)
      })
    )

    visualiser.destruct()
  }
)

// =============================================================================
// 3b. Geographic regular 0.25° (1440x720 global forecast): CPU vs GPU scrub
// =============================================================================

test.skipIf(!hasGeoBlend)(
  'time-interpolation geographic regular 0.25deg scrub',
  async () => {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      100_000,
      createOptions({ speedExponent: 1, speedFactor: 0.0418 })
    )
    await visualiser.initialise(createColormap())
    const compA = landComponents(0.25, 0)
    const compB = landComponents(0.25, 1)
    const fieldA = RegularVelocityChunk.fromComponents(
      compA.grid,
      compA.u,
      compA.v
    )
    const fieldB = RegularVelocityChunk.fromComponents(
      compB.grid,
      compB.u,
      compB.v
    )
    const uOut = new Float32Array(compA.u.length)
    const vOut = new Float32Array(compA.v.length)

    visualiser.setVelocityField(fieldA, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const still: GeographicView = {
      shaderData: mercatorShaderData,
      projectionData: worldProjection(0),
      metresPerPixel: 20_000,
      spawnTable: worldSpawnTable(32),
      worldCopies: [0, 0],
      cameraChanged: false
    }

    report(
      'time-interp geo regular 0.25deg 100k scrub CPU blend+upload | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        const s = 1 - t
        for (let k = 0; k < uOut.length; k++) {
          uOut[k] = s * compA.u[k]! + t * compB.u[k]!
          vOut[k] = s * compA.v[k]! + t * compB.v[k]!
        }
        visualiser.setVelocityField(
          RegularVelocityChunk.fromComponents(compA.grid, uOut, vOut),
          false
        )
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )

    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    report(
      'time-interp geo regular 0.25deg 100k scrub GPU setVelocityBlend | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        visualiser.setVelocityBlend(t)
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )

    visualiser.destruct()
  }
)

// =============================================================================
// 4. Geographic curvilinear (shared grid): single vs blended + CPU vs GPU scrub
// =============================================================================

test.skipIf(!hasGeoBlend)(
  'time-interpolation geographic curvilinear single vs blended and scrub',
  async () => {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      100_000,
      createOptions({ speedFactor: 0.02 })
    )
    await visualiser.initialise(createColormap())

    const coords = coastalCoordinates()
    const fieldA = curvilinearField(coords)
    const grid = fieldA.grid
    const n = grid.nx * grid.ny
    const uA = new Float32Array(n)
    const vA = new Float32Array(n)
    const uB = new Float32Array(n)
    const vB = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const col = i % grid.nx
      const row = Math.floor(i / grid.nx)
      const val = fieldA.cellVelocity(col, row)
      if (val) {
        uA[i] = val[0]
        vA[i] = val[1]
        uB[i] = val[0] * 0.6 - val[1] * 0.5
        vB[i] = val[1] * 0.6 + val[0] * 0.5
      } else {
        uA[i] = Number.NaN
        vA[i] = Number.NaN
        uB[i] = Number.NaN
        vB[i] = Number.NaN
      }
    }
    const fieldB = new CurvilinearVelocityField(grid, uB, vB)
    const uOut = new Float32Array(n)
    const vOut = new Float32Array(n)

    visualiser.setVelocityField(fieldA, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const still = coastViewOf(grid)
    const moving = { ...still, cameraChanged: true }

    report(
      'time-interp geo curvilinear 100k single | static camera',
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k single | moving camera',
      measure(gl, () => {
        visualiser.setView(moving)
        visualiser.renderFrame(DT)
      })
    )

    report(
      'time-interp geo curvilinear 100k scrub CPU blend+upload | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        const s = 1 - t
        for (let k = 0; k < n; k++) {
          uOut[k] = s * uA[k]! + t * uB[k]!
          vOut[k] = s * vA[k]! + t * vB[k]!
        }
        visualiser.setVelocityField(
          new CurvilinearVelocityField(grid, uOut, vOut),
          false
        )
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k scrub CPU blend+upload | moving camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        const s = 1 - t
        for (let k = 0; k < n; k++) {
          uOut[k] = s * uA[k]! + t * uB[k]!
          vOut[k] = s * vA[k]! + t * vB[k]!
        }
        visualiser.setVelocityField(
          new CurvilinearVelocityField(grid, uOut, vOut),
          false
        )
        visualiser.setView(moving)
        visualiser.renderFrame(DT)
      })
    )

    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    report(
      'time-interp geo curvilinear 100k blended t=0.5 | static camera',
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k blended t=0.5 | moving camera',
      measure(gl, () => {
        visualiser.setView(moving)
        visualiser.renderFrame(DT)
      })
    )

    report(
      'time-interp geo curvilinear 100k scrub GPU setVelocityBlend | static camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        visualiser.setVelocityBlend(t)
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k scrub GPU setVelocityBlend | moving camera',
      measure(gl, i => {
        const t = ((i % 20) + 1) / 21
        visualiser.setVelocityBlend(t)
        visualiser.setView(moving)
        visualiser.renderFrame(DT)
      })
    )

    visualiser.destruct()
  }
)
