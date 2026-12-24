// GPU time interpolation benchmarks: single-field vs blended renderFrame and
// CPU-blend + upload vs GPU uniform-only time-slider scrubbing.
// Run with `npm run bench -- --filter time-interpolation`.
import { test } from 'vite-plus/test'
import { CurvilinearVelocityField } from '@/geographic/curvilinear-velocity-field'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'
import type { StreamlineVelocityField } from '@/geographic/velocity-field'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import { VelocityImage } from '@/utils/velocity-image'
import { StreamlineVisualiser } from '@/visualiser'
import { coastalCoordinates, curvilinearField, viewOf } from './curvilinear-fixtures'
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

interface ComponentPair {
  u: Float32Array
  v: Float32Array
}

function vortexComponents(
  width: number,
  height: number,
  phase: number
): ComponentPair {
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
function blendComponents(
  from: ComponentPair,
  to: ComponentPair,
  out: ComponentPair,
  t: number
): void {
  const s = 1 - t
  for (let i = 0; i < out.u.length; i++) {
    out.u[i] = s * from.u[i]! + t * to.u[i]!
    out.v[i] = s * from.v[i]! + t * to.v[i]!
  }
}

function landComponents(spacing: number, phase: number): {
  grid: RegularVelocityChunk['grid']
  pair: ComponentPair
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
  return { grid: base.grid, pair: { u, v } }
}

function scrubFactor(step: number): number {
  return ((step % 20) + 1) / 21
}

interface GeoCpuScrubConfig {
  gl: WebGL2RenderingContext
  visualiser: GeographicStreamlineVisualiser
  name: string
  from: ComponentPair
  to: ComponentPair
  out: ComponentPair
  buildField: (u: Float32Array, v: Float32Array) => StreamlineVelocityField
  viewAt: (step: number) => GeographicView
}

function measureGeoCpuScrub(config: GeoCpuScrubConfig): void {
  report(
    config.name,
    measure(config.gl, i => {
      blendComponents(config.from, config.to, config.out, scrubFactor(i))
      config.visualiser.setVelocityField(
        config.buildField(config.out.u, config.out.v),
        false
      )
      config.visualiser.setView(config.viewAt(i))
      config.visualiser.renderFrame(DT)
    })
  )
}

function measureGeoGpuScrub(
  gl: WebGL2RenderingContext,
  visualiser: GeographicStreamlineVisualiser,
  name: string,
  viewAt: (step: number) => GeographicView
): void {
  report(
    name,
    measure(gl, i => {
      visualiser.setVelocityBlend(scrubFactor(i))
      visualiser.setView(viewAt(i))
      visualiser.renderFrame(DT)
    })
  )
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
      const out: ComponentPair = {
        u: new Float32Array(w * h),
        v: new Float32Array(w * h)
      }
      const imgA = VelocityImage.fromComponents(compA.u, compA.v, w, h)
      const imgB = VelocityImage.fromComponents(compB.u, compB.v, w, h)
      visualiser.setVelocityImage(imgA, true)
      visualiser.start()

      report(
        `time-interp planar scrub ${w}x${h} CPU blend+upload + renderFrame`,
        measure(gl, i => {
          blendComponents(compA, compB, out, scrubFactor(i))
          visualiser.setVelocityImage(
            VelocityImage.fromComponents(out.u, out.v, w, h),
            false
          )
          visualiser.renderFrame(DT)
        })
      )

      visualiser.setVelocityImages(imgA, imgB, 0.5, false)
      report(
        `time-interp planar scrub ${w}x${h} GPU setVelocityBlend + renderFrame`,
        measure(gl, i => {
          visualiser.setVelocityBlend(scrubFactor(i))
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
      compA.pair.u,
      compA.pair.v
    )
    const fieldB = RegularVelocityChunk.fromComponents(
      compB.grid,
      compB.pair.u,
      compB.pair.v
    )
    const out: ComponentPair = {
      u: new Float32Array(compA.pair.u.length),
      v: new Float32Array(compA.pair.v.length)
    }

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
    const still = () => view(false)
    const moving = (i: number) => view(true, (i % 50) * 0.001)
    const buildRegular = (u: Float32Array, v: Float32Array) =>
      RegularVelocityChunk.fromComponents(compA.grid, u, v)

    report(
      'time-interp geo regular 100k single | static camera',
      measure(gl, () => {
        visualiser.setView(still())
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k single | moving camera',
      measure(gl, i => {
        visualiser.setView(moving(i))
        visualiser.renderFrame(DT)
      })
    )

    measureGeoCpuScrub({
      gl,
      visualiser,
      name: 'time-interp geo regular 100k scrub CPU blend+upload | static camera',
      from: compA.pair,
      to: compB.pair,
      out,
      buildField: buildRegular,
      viewAt: still
    })
    measureGeoCpuScrub({
      gl,
      visualiser,
      name: 'time-interp geo regular 100k scrub CPU blend+upload | moving camera',
      from: compA.pair,
      to: compB.pair,
      out,
      buildField: buildRegular,
      viewAt: moving
    })

    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    report(
      'time-interp geo regular 100k blended t=0.5 | static camera',
      measure(gl, () => {
        visualiser.setView(still())
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo regular 100k blended t=0.5 | moving camera',
      measure(gl, i => {
        visualiser.setView(moving(i))
        visualiser.renderFrame(DT)
      })
    )

    measureGeoGpuScrub(
      gl,
      visualiser,
      'time-interp geo regular 100k scrub GPU setVelocityBlend | static camera',
      still
    )
    measureGeoGpuScrub(
      gl,
      visualiser,
      'time-interp geo regular 100k scrub GPU setVelocityBlend | moving camera',
      moving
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
      compA.pair.u,
      compA.pair.v
    )
    const fieldB = RegularVelocityChunk.fromComponents(
      compB.grid,
      compB.pair.u,
      compB.pair.v
    )
    const out: ComponentPair = {
      u: new Float32Array(compA.pair.u.length),
      v: new Float32Array(compA.pair.v.length)
    }

    visualiser.setVelocityField(fieldA, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const stillView: GeographicView = {
      shaderData: mercatorShaderData,
      projectionData: worldProjection(0),
      metresPerPixel: 20_000,
      spawnTable: worldSpawnTable(32),
      worldCopies: [0, 0],
      cameraChanged: false
    }
    const still = () => stillView

    measureGeoCpuScrub({
      gl,
      visualiser,
      name: 'time-interp geo regular 0.25deg 100k scrub CPU blend+upload | static camera',
      from: compA.pair,
      to: compB.pair,
      out,
      buildField: (u, v) => RegularVelocityChunk.fromComponents(compA.grid, u, v),
      viewAt: still
    })

    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    measureGeoGpuScrub(
      gl,
      visualiser,
      'time-interp geo regular 0.25deg 100k scrub GPU setVelocityBlend | static camera',
      still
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
    const compA: ComponentPair = {
      u: new Float32Array(n),
      v: new Float32Array(n)
    }
    const compB: ComponentPair = {
      u: new Float32Array(n),
      v: new Float32Array(n)
    }
    for (let i = 0; i < n; i++) {
      const val = fieldA.cellVelocity(i % grid.nx, Math.floor(i / grid.nx))
      if (val) {
        compA.u[i] = val[0]
        compA.v[i] = val[1]
        compB.u[i] = val[0] * 0.6 - val[1] * 0.5
        compB.v[i] = val[1] * 0.6 + val[0] * 0.5
      } else {
        compA.u[i] = Number.NaN
        compA.v[i] = Number.NaN
        compB.u[i] = Number.NaN
        compB.v[i] = Number.NaN
      }
    }
    const fieldB = new CurvilinearVelocityField(grid, compB.u, compB.v)
    const out: ComponentPair = {
      u: new Float32Array(n),
      v: new Float32Array(n)
    }

    visualiser.setVelocityField(fieldA, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const stillView = viewOf([grid.west, grid.east, grid.south, grid.north])
    const movingView = { ...stillView, cameraChanged: true }
    const still = () => stillView
    const moving = () => movingView
    const buildCurv = (u: Float32Array, v: Float32Array) =>
      new CurvilinearVelocityField(grid, u, v)

    report(
      'time-interp geo curvilinear 100k single | static camera',
      measure(gl, () => {
        visualiser.setView(still())
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k single | moving camera',
      measure(gl, () => {
        visualiser.setView(moving())
        visualiser.renderFrame(DT)
      })
    )

    measureGeoCpuScrub({
      gl,
      visualiser,
      name: 'time-interp geo curvilinear 100k scrub CPU blend+upload | static camera',
      from: compA,
      to: compB,
      out,
      buildField: buildCurv,
      viewAt: still
    })
    measureGeoCpuScrub({
      gl,
      visualiser,
      name: 'time-interp geo curvilinear 100k scrub CPU blend+upload | moving camera',
      from: compA,
      to: compB,
      out,
      buildField: buildCurv,
      viewAt: moving
    })

    visualiser.setVelocityFields(fieldA, fieldB, 0.5, false)
    await visualiser.prepare(mercatorShaderData)

    report(
      'time-interp geo curvilinear 100k blended t=0.5 | static camera',
      measure(gl, () => {
        visualiser.setView(still())
        visualiser.renderFrame(DT)
      })
    )
    report(
      'time-interp geo curvilinear 100k blended t=0.5 | moving camera',
      measure(gl, () => {
        visualiser.setView(moving())
        visualiser.renderFrame(DT)
      })
    )

    measureGeoGpuScrub(
      gl,
      visualiser,
      'time-interp geo curvilinear 100k scrub GPU setVelocityBlend | static camera',
      still
    )
    measureGeoGpuScrub(
      gl,
      visualiser,
      'time-interp geo curvilinear 100k scrub GPU setVelocityBlend | moving camera',
      moving
    )

    visualiser.destruct()
  }
)

// =============================================================================
// 5. Geographic regular 0.5° scrubbing with inflowSeeding + viewportBuffer
// =============================================================================

test.skipIf(!hasGeoBlend)(
  'time-interpolation geographic regular inflow+viewport scrub',
  async () => {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      100_000,
      createOptions({
        speedExponent: 1,
        speedFactor: 0.0418,
        inflowSeeding: true,
        viewportBuffer: true
      })
    )
    await visualiser.initialise(createColormap())
    const compA = landComponents(0.5, 0)
    const compB = landComponents(0.5, 1)
    const fieldA = RegularVelocityChunk.fromComponents(
      compA.grid,
      compA.pair.u,
      compA.pair.v
    )
    const fieldB = RegularVelocityChunk.fromComponents(
      compB.grid,
      compB.pair.u,
      compB.pair.v
    )
    visualiser.setVelocityFields(fieldA, fieldB, 0.25, true)
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()

    const stillView: GeographicView = {
      shaderData: mercatorShaderData,
      projectionData: worldProjection(0),
      metresPerPixel: 20_000,
      spawnTable: worldSpawnTable(32),
      worldCopies: [0, 0],
      cameraChanged: false
    }

    report(
      'time-interp geo regular 100k inflow+viewport scrub GPU | static camera',
      measure(gl, i => {
        // Small 0.01 slider ticks matching smooth 60 fps scrubbing.
        visualiser.setVelocityBlend(((i % 40) + 1) * 0.01)
        visualiser.setView(stillView)
        visualiser.renderFrame(DT)
      })
    )

    visualiser.destruct()
  }
)
