import { expect, test } from 'vite-plus/test'
import {
  gridWraps,
  MISSING_FLOAT_SENTINEL,
  RegularVelocityChunk,
  setVelocityGridUniforms,
  type RegularGrid,
  type VelocityTextureEncoding
} from '@/geographic/regular-velocity-chunk'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import { VelocityImage } from '@/utils/velocity-image'
import isMissingVelocity from '../src/shaders/is_missing_velocity.glsl?raw'
import sampleVelocity from '../src/shaders/sample_velocity.glsl?raw'
import { createWebGl2Context } from './utils'

type Sample = [number, number] | null

interface GpuSampleResult {
  velocity: Sample
  hasVelocity: boolean
  fetchCount: number
}

interface TextureSource {
  grid: RegularGrid
  wraps: boolean
  encoding: VelocityTextureEncoding
  createTexture: (gl: WebGL2RenderingContext) => WebGLTexture
}

function fromChunk(chunk: RegularVelocityChunk): TextureSource {
  return {
    grid: chunk.grid,
    wraps: chunk.wraps,
    encoding: { type: 'float' },
    createTexture: gl => chunk.createTexture(gl)
  }
}

function buildField(
  grid: RegularGrid,
  f: (column: number, row: number) => [number, number] | null
): { u: Float32Array; v: Float32Array } {
  const u = new Float32Array(grid.nx * grid.ny)
  const v = new Float32Array(grid.nx * grid.ny)
  for (let row = 0; row < grid.ny; row++) {
    for (let column = 0; column < grid.nx; column++) {
      const value = f(column, row)
      u[row * grid.nx + column] = value?.[0] ?? NaN
      v[row * grid.nx + column] = value?.[1] ?? NaN
    }
  }
  return { u, v }
}

interface GpuSampler {
  sample: (
    source: RegularVelocityChunk | TextureSource,
    positions: [number, number][]
  ) => GpuSampleResult[]
  destruct: () => void
}

/**
 * Creates a reusable GPU harness that evaluates `sample_velocity` and
 * `has_velocity` while counting the exact number of `texelFetch` calls
 * executed inside `sample_velocity`.
 */
async function createGpuSampler(): Promise<GpuSampler> {
  const gl = createWebGl2Context()
  if (!gl.getExtension('EXT_color_buffer_float')) {
    throw new Error('EXT_color_buffer_float is required for this test.')
  }

  const vertex = new VertexShader(
    gl,
    `#version 300 es
    void main() {
      vec2 corners[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
      gl_Position = vec4(corners[gl_VertexID], 0.0, 1.0);
    }`
  )
  const fragment = new FragmentShader(
    gl,
    `#version 300 es
    precision highp float;
    precision highp int;
    int g_fetch_count = 0;
    vec4 counted_texel_fetch(highp sampler2D s, ivec2 p, int lod) {
      g_fetch_count++;
      return texelFetch(s, p, lod);
    }
    #define texelFetch counted_texel_fetch
    ${isMissingVelocity}
    ${sampleVelocity}
    #undef texelFetch
    uniform sampler2D u_positions;
    uniform highp sampler2D u_values;
    uniform VelocityGrid u_grid;
    out vec4 color;
    void main() {
      vec2 lonlat = radians(texelFetch(u_positions, ivec2(gl_FragCoord.x, 0), 0).xy);
      g_fetch_count = 0;
      vec2 velocity;
      bool valid = sample_velocity(u_values, u_grid, lonlat, velocity);
      int fetches = g_fetch_count;
      bool has = has_velocity(u_values, u_grid, lonlat);
      float flags = (valid ? 1.0 : 0.0) + (has ? 2.0 : 0.0);
      color = vec4(velocity, flags, float(fetches));
    }`
  )
  const program = new ShaderProgram(gl, vertex, fragment)
  await program.link()
  const framebuffer = gl.createFramebuffer()
  if (!framebuffer) throw new Error('Failed to create framebuffer.')

  const sample = (
    source: RegularVelocityChunk | TextureSource,
    positions: [number, number][]
  ): GpuSampleResult[] => {
    const count = positions.length
    program.use()

    const positionTexture = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, positionTexture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, count, 1)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      count,
      1,
      gl.RG,
      gl.FLOAT,
      Float32Array.from(positions.flat())
    )

    const valueTexture = source.createTexture(gl)

    const target = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, target)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, count, 1)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      target,
      0
    )
    expect(gl.checkFramebufferStatus(gl.FRAMEBUFFER)).toBe(
      gl.FRAMEBUFFER_COMPLETE
    )

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, positionTexture)
    gl.uniform1i(program.getUniformLocation('u_positions'), 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, valueTexture)
    gl.uniform1i(program.getUniformLocation('u_values'), 1)
    if (source instanceof RegularVelocityChunk) {
      source.setUniforms(program, 'u_grid')
    } else {
      setVelocityGridUniforms(
        program,
        'u_grid',
        source.grid,
        source.wraps,
        source.encoding
      )
    }

    gl.viewport(0, 0, count, 1)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    const pixels = new Float32Array(4 * count)
    gl.readPixels(0, 0, count, 1, gl.RGBA, gl.FLOAT, pixels)
    expect(gl.getError()).toBe(gl.NO_ERROR)

    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.deleteTexture(positionTexture)
    gl.deleteTexture(valueTexture)
    gl.deleteTexture(target)

    return positions.map((_, i) => {
      const flags = Math.round(pixels[4 * i + 2] as number)
      const valid = (flags & 1) !== 0
      const hasVelocity = (flags & 2) !== 0
      return {
        velocity: valid
          ? [pixels[4 * i] as number, pixels[4 * i + 1] as number]
          : null,
        hasVelocity,
        fetchCount: Math.round(pixels[4 * i + 3] as number)
      }
    })
  }

  return {
    sample,
    destruct: () => {
      program.destruct()
      gl.deleteFramebuffer(framebuffer)
    }
  }
}

async function sampleOnGpuWithCounts(
  source: RegularVelocityChunk | TextureSource,
  positions: [number, number][]
): Promise<GpuSampleResult[]> {
  const sampler = await createGpuSampler()
  try {
    return sampler.sample(source, positions)
  } finally {
    sampler.destruct()
  }
}

function expectSampleClose(
  actual: Sample,
  expected: Sample,
  tolerance: number,
  label: string
): void {
  if (expected === null) {
    expect(actual, `${label}: should be missing`).toBeNull()
    return
  }
  expect(actual, `${label}: should be valid`).not.toBeNull()
  expect(Math.abs(actual![0] - expected[0]), `${label}: u`).toBeLessThan(
    tolerance
  )
  expect(Math.abs(actual![1] - expected[1]), `${label}: v`).toBeLessThan(
    tolerance
  )
}

test('sample_velocity uses at most 4 texel fetches and matches CPU across all 4 sub-texel quadrants', async () => {
  // Nonlinear field so every corner has a distinct (u, v) and any wrong weight
  // or corner index causes a large discrepancy.
  const grids: { name: string; grid: RegularGrid }[] = [
    {
      name: 'north-to-south (dy < 0)',
      grid: { crs: 'EPSG:4326', nx: 5, ny: 5, x0: 10, y0: 20, dx: 1, dy: -1 }
    },
    {
      name: 'south-to-north (dy > 0)',
      grid: { crs: 'EPSG:4326', nx: 5, ny: 5, x0: 10, y0: 16, dx: 1, dy: 1 }
    }
  ]

  // Fractions spanning all 4 quadrants, exact cell centre, exact edges, and
  // values right around the 0.5 nearest-cell transition.
  const fractions: [number, number, number][] = [
    // [fx, fy, expectedFetchCount]
    [0.2, 0.25, 4], // quadrant (0, 0)
    [0.8, 0.25, 4], // quadrant (1, 0)
    [0.2, 0.75, 4], // quadrant (0, 1)
    [0.8, 0.75, 4], // quadrant (1, 1)
    [0.49, 0.49, 4],
    [0.51, 0.49, 4],
    [0.49, 0.51, 4],
    [0.51, 0.51, 4],
    [0.0, 0.0, 1], // exact cell centre: only nearest fetch needed
    [0.5, 0.0, 2], // exact row centre: 2 fetches
    [0.0, 0.5, 2], // exact column centre: 2 fetches
    [0.5, 0.5, 4] // exact midpoint between 4 cells
  ]

  for (const { name, grid } of grids) {
    const { u, v } = buildField(grid, (c, r) => [
      1.5 + 3.1 * c * c - 2.3 * r + 0.7 * c * r,
      -4.2 - 1.7 * c + 2.9 * r * r - 0.5 * c * r
    ])
    const chunk = RegularVelocityChunk.fromComponents(grid, u, v)

    const positions: [number, number][] = fractions.map(([fx, fy]) => [
      grid.x0 + (2 + fx) * grid.dx,
      grid.y0 + (2 + fy) * grid.dy
    ])

    const results = await sampleOnGpuWithCounts(chunk, positions)
    results.forEach((result, i) => {
      const [fx, fy, expectedFetches] = fractions[i]!
      const expected = chunk.sample(...positions[i]!)
      expect(
        result.fetchCount,
        `${name} (${fx}, ${fy}) fetch count`
      ).toBeLessThanOrEqual(4)
      expect(result.fetchCount, `${name} (${fx}, ${fy}) exact fetch count`).toBe(
        expectedFetches
      )
      expect(result.hasVelocity, `${name} (${fx}, ${fy}) has_velocity`).toBe(
        expected !== null
      )
      expectSampleClose(
        result.velocity,
        expected,
        1e-4,
        `${name} (${fx}, ${fy})`
      )
    })
  }
})

test('sample_velocity matches CPU for every missing-neighbour bitmask across all 4 quadrants', async () => {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 2,
    ny: 2,
    x0: 0,
    y0: 1,
    dx: 1,
    dy: -1
  }
  const corners: [number, number][] = [
    [1.2, -0.8], // (0, 0)
    [-3.4, 2.1], // (1, 0)
    [5.6, 4.3], // (0, 1)
    [-7.8, -6.5] // (1, 1)
  ]
  const quadrants: [number, number, number][] = [
    // [fx, fy, nearestBitIndex]
    [0.25, 0.3, 0], // nearest (0, 0)
    [0.75, 0.3, 1], // nearest (1, 0)
    [0.25, 0.7, 2], // nearest (0, 1)
    [0.75, 0.7, 3] // nearest (1, 1)
  ]
  const positions: [number, number][] = quadrants.map(([fx, fy]) => [
    grid.x0 + fx * grid.dx,
    grid.y0 + fy * grid.dy
  ])

  const sampler = await createGpuSampler()
  try {
    for (let mask = 0; mask < 16; mask++) {
      const { u, v } = buildField(grid, (c, r) => {
        const bit = r * 2 + c
        return (mask & (1 << bit)) !== 0 ? corners[bit]! : null
      })
      const chunk = RegularVelocityChunk.fromComponents(grid, u, v)
      const results = sampler.sample(chunk, positions)

      results.forEach((result, i) => {
        const [fx, fy, nearestBit] = quadrants[i]!
        const nearestValid = (mask & (1 << nearestBit)) !== 0
        const expected = chunk.sample(...positions[i]!)

        expect(result.hasVelocity).toBe(nearestValid)
        if (!nearestValid) {
          // Missing nearest cell returns immediately after 1 fetch.
          expect(result.velocity).toBeNull()
          expect(result.fetchCount).toBe(1)
        } else {
          // Nearest cell reused + 3 remaining corners fetched = 4 total.
          expect(result.fetchCount).toBe(4)
          expectSampleClose(
            result.velocity,
            expected,
            1e-4,
            `mask=${mask} (${fx}, ${fy})`
          )
        }
      })
    }
  } finally {
    sampler.destruct()
  }
})

test('sample_velocity handles non-wrapping boundary edges and out-of-bounds early-out', async () => {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 4,
    ny: 3,
    x0: 10,
    y0: 50,
    dx: 2,
    dy: -2
  }
  const { u, v } = buildField(grid, (c, r) => [
    10 + c * 3 + r * 0.5,
    -5 - r * 2 + c * 0.25
  ])
  const chunk = RegularVelocityChunk.fromComponents(grid, u, v)

  const cases: { label: string; col: number; row: number; fetches: number }[] =
    [
      // Outer half-cell strips (nearest is on the edge, 2 corners out of bounds).
      { label: 'west strip', col: -0.3, row: 1.25, fetches: 2 },
      { label: 'east strip', col: 3.3, row: 1.75, fetches: 2 },
      { label: 'north strip', col: 1.75, row: -0.3, fetches: 2 },
      { label: 'south strip', col: 1.25, row: 2.3, fetches: 2 },
      // Outer half-cell corners (nearest is corner cell, 3 corners out of bounds).
      { label: 'NW corner', col: -0.3, row: -0.3, fetches: 1 },
      { label: 'NE corner', col: 3.3, row: -0.3, fetches: 1 },
      { label: 'SW corner', col: -0.3, row: 2.3, fetches: 1 },
      { label: 'SE corner', col: 3.3, row: 2.3, fetches: 1 },
      // Just outside domain: bounds check fails before any texelFetch.
      { label: 'outside west', col: -0.6, row: 1.0, fetches: 0 },
      { label: 'outside east', col: 3.6, row: 1.0, fetches: 0 },
      { label: 'outside north', col: 1.0, row: -0.6, fetches: 0 },
      { label: 'outside south', col: 1.0, row: 2.6, fetches: 0 }
    ]

  const positions: [number, number][] = cases.map(({ col, row }) => [
    grid.x0 + col * grid.dx,
    grid.y0 + row * grid.dy
  ])

  const results = await sampleOnGpuWithCounts(chunk, positions)
  results.forEach((result, i) => {
    const { label, fetches } = cases[i]!
    const expected = chunk.sample(...positions[i]!)
    expect(result.fetchCount, `${label} fetch count`).toBe(fetches)
    expect(result.hasVelocity, `${label} has_velocity`).toBe(expected !== null)
    expectSampleClose(result.velocity, expected, 1e-4, label)
  })
})

test('sample_velocity wraps across the antimeridian in all quadrants, including missing wrapped neighbours', async () => {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 36,
    ny: 19,
    x0: 0,
    y0: 90,
    dx: 10,
    dy: -10
  }
  // Make column 35 row 5 missing to test missing wrapped neighbours, while
  // keeping row 6/7 fully valid across the seam.
  const { u, v } = buildField(grid, (c, r) => {
    if (c === 35 && r === 5) return null
    return [c * 0.5 - r * 0.25, -2 + r * 0.4 + c * 0.1]
  })
  const chunk = RegularVelocityChunk.fromComponents(grid, u, v)
  expect(chunk.wraps).toBe(true)

  const cases: { label: string; lon: number; lat: number; fetches: number }[] =
    [
      // Across seam between col 35 (350°) and col 0 (0°), all 4 quadrants.
      { label: 'seam q00 (col -0.75, row 6.25)', lon: -7.5, lat: 27.5, fetches: 4 },
      { label: 'seam q10 (col -0.25, row 6.25)', lon: -2.5, lat: 27.5, fetches: 4 },
      { label: 'seam q01 (col -0.75, row 6.75)', lon: -7.5, lat: 22.5, fetches: 4 },
      { label: 'seam q11 (col -0.25, row 6.75)', lon: -2.5, lat: 22.5, fetches: 4 },
      // Same positions expressed near +360°.
      { label: 'seam +360 q00', lon: 352.5, lat: 27.5, fetches: 4 },
      { label: 'seam +360 q10', lon: 357.5, lat: 27.5, fetches: 4 },
      // Missing wrapped neighbour at (35, 5): nearest is (0, 5) -> valid with 4 fetches.
      { label: 'missing wrapped neighbour (nearest valid)', lon: -2.5, lat: 37.5, fetches: 4 },
      // Nearest IS the missing wrapped cell (35, 5) -> invalid with 1 fetch.
      { label: 'missing wrapped nearest', lon: -7.5, lat: 37.5, fetches: 1 }
    ]

  const positions: [number, number][] = cases.map(({ lon, lat }) => [lon, lat])
  const results = await sampleOnGpuWithCounts(chunk, positions)

  results.forEach((result, i) => {
    const { label, fetches } = cases[i]!
    const expected = chunk.sample(...positions[i]!)
    expect(result.fetchCount, `${label} fetch count`).toBe(fetches)
    expect(result.hasVelocity, `${label} has_velocity`).toBe(expected !== null)
    expectSampleClose(result.velocity, expected, 1e-3, label)
  })
})

test('sample_velocity works across RG8, RG16F, and RG32F encodings (including EPSG:3857)', async () => {
  const grid: RegularGrid = {
    crs: 'EPSG:4326',
    nx: 4,
    ny: 4,
    x0: 0,
    y0: 3,
    dx: 1,
    dy: -1
  }
  const { u, v } = buildField(grid, (c, r) =>
    c === 1 && r === 1 ? null : [-8 + 4 * c + r, 6 - 3 * r - 0.5 * c]
  )
  const floatChunk = RegularVelocityChunk.fromComponents(grid, u, v)
  const rg8Chunk = RegularVelocityChunk.fromImage(
    grid,
    VelocityImage.fromComponents(u, v, grid.nx, grid.ny)
  )

  // RG16F texture with explicit missingThreshold = -65000 and sentinel -65504.
  const rg16fSource: TextureSource = {
    grid,
    wraps: gridWraps(grid),
    encoding: { type: 'float', missingThreshold: -65000 },
    createTexture: gl => {
      const data = new Float32Array(2 * grid.nx * grid.ny)
      for (let i = 0; i < grid.nx * grid.ny; i++) {
        const valid = Number.isFinite(u[i]) && Number.isFinite(v[i])
        data[2 * i] = valid ? (u[i] as number) : -65504
        data[2 * i + 1] = valid ? (v[i] as number) : -65504
      }
      const texture = gl.createTexture()
      if (!texture) throw new Error('Failed to create RG16F texture.')
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG16F, grid.nx, grid.ny)
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        grid.nx,
        grid.ny,
        gl.RG,
        gl.FLOAT,
        data
      )
      gl.bindTexture(gl.TEXTURE_2D, null)
      return texture
    }
  }

  // RG32F external texture with explicit MISSING_FLOAT_SENTINEL.
  const rg32fSource = fromChunk(floatChunk)

  const positions: [number, number][] = [
    [0.25, 2.75], // quadrant (0, 0), all valid
    [1.75, 1.25], // quadrant (1, 1) around (1, 1) missing -> nearest is (2, 2) valid
    [0.35, 1.65], // nearest is (0, 1) valid, neighbour (1, 1) missing
    [1.2, 1.8], // nearest is (1, 1) missing -> early-out with 1 fetch
    [2.0, 1.0] // exact cell centre (2, 2) -> 1 fetch
  ]
  const expectedFetches = [4, 4, 4, 1, 1]

  const sampler = await createGpuSampler()
  try {
    const rg32fResults = sampler.sample(rg32fSource, positions)
    const rg16fResults = sampler.sample(rg16fSource, positions)
    const rg8Results = sampler.sample(rg8Chunk, positions)

    const rg8Tolerance = 16 / 254 + 1e-3
    positions.forEach((pos, i) => {
      const expected = floatChunk.sample(...pos)
      const fetches = expectedFetches[i]!

      expect(rg32fResults[i]!.fetchCount).toBe(fetches)
      expect(rg16fResults[i]!.fetchCount).toBe(fetches)
      expect(rg8Results[i]!.fetchCount).toBe(fetches)

      expectSampleClose(
        rg32fResults[i]!.velocity,
        expected,
        1e-4,
        `RG32F[${i}]`
      )
      expectSampleClose(
        rg16fResults[i]!.velocity,
        expected,
        1e-2,
        `RG16F[${i}]`
      )
      expectSampleClose(
        rg8Results[i]!.velocity,
        expected,
        rg8Tolerance,
        `RG8[${i}]`
      )
    })

    // Also verify EPSG:3857 Mercator grid with non-missing and missing cells.
    const worldSize = 2 * Math.PI * 6378137
    const mercGrid: RegularGrid = {
      crs: 'EPSG:3857',
      nx: 4,
      ny: 4,
      x0: -200000,
      y0: 6800000,
      dx: 100000,
      dy: -100000
    }
    const mercField = buildField(mercGrid, (c, r) =>
      c === 2 && r === 1
        ? null
        : [1 + 0.5 * c - 0.3 * r, -2 + 0.4 * r + 0.2 * c]
    )
    const mercChunk = RegularVelocityChunk.fromComponents(
      mercGrid,
      mercField.u,
      mercField.v
    )
    const toLonLat = (x: number, y: number): [number, number] => [
      (x / (worldSize / 2)) * 180,
      (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * (180 / Math.PI)
    ]
    const mercPositions: [number, number][] = [
      toLonLat(
        mercGrid.x0 + 0.3 * mercGrid.dx,
        mercGrid.y0 + 0.7 * mercGrid.dy
      ),
      toLonLat(
        mercGrid.x0 + 1.8 * mercGrid.dx,
        mercGrid.y0 + 1.2 * mercGrid.dy
      ), // nearest (2, 1) missing
      toLonLat(
        mercGrid.x0 + 1.3 * mercGrid.dx,
        mercGrid.y0 + 1.2 * mercGrid.dy
      ) // nearest (1, 1) valid, (2, 1) missing
    ]
    const mercResults = sampler.sample(mercChunk, mercPositions)
    expect(mercResults[0]!.fetchCount).toBe(4)
    expect(mercResults[1]!.fetchCount).toBe(1)
    expect(mercResults[2]!.fetchCount).toBe(4)
    mercPositions.forEach((pos, i) => {
      // Float32 Mercator trig precision at high latitude is ~2e-3.
      expectSampleClose(
        mercResults[i]!.velocity,
        mercChunk.sample(...pos),
        2e-3,
        `EPSG:3857[${i}]`
      )
    })
  } finally {
    sampler.destruct()
  }

  // Confirm sentinel constant is strictly below default threshold.
  expect(MISSING_FLOAT_SENTINEL).toBeLessThan(-1e38)
})
