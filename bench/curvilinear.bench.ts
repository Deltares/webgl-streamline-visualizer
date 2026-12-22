// Curvilinear and nested fields: sampling on the GPU, grid setup, and whole
// frames. Run with `npm run bench -- --filter curvilinear`.
import { test } from 'vite-plus/test'
import { CurvilinearLookupBuilder } from '@/geographic/curvilinear-lookup'
import { CurvilinearGrid } from '@/geographic/curvilinear-velocity-field'
import {
  NestedVelocityField,
  VelocityFieldTextures,
  type VelocityField
} from '@/geographic/velocity-field'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import { FragmentShader, VertexShader } from '@/utils/shader'
import { ShaderProgram } from '@/utils/shader-program'
import isMissingVelocity from '../src/shaders/is_missing_velocity.glsl?raw'
import sampleCurvilinear from '../src/shaders/sample_curvilinear.glsl?raw'
import sampleField from '../src/shaders/sample_field.glsl?raw'
import sampleVelocity from '../src/shaders/sample_velocity.glsl?raw'
import {
  OCEAN,
  coastalCoordinates,
  curvilinearField,
  evenCoordinates,
  oceanField,
  type Coordinates
} from './curvilinear-fixtures'
import {
  DT,
  HEIGHT,
  WIDTH,
  createColormap,
  createContext,
  createOptions,
  measure,
  mercatorShaderData,
  report,
  stats
} from './utils'

type Box = readonly [west: number, east: number, south: number, north: number]

// Samples per draw: 2048 × 2048.
const SIZE = 2048
// Draws per call: with little to do, the GPU lowers its clock and times vary.
const DRAWS = 4

function sampler(gl: WebGL2RenderingContext, isCoarse: boolean): ShaderProgram {
  return new ShaderProgram(
    gl,
    new VertexShader(
      gl,
      `#version 300 es
      void main() {
        vec2 corners[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
        gl_Position = vec4(corners[gl_VertexID], 0.0, 1.0);
      }`
    ),
    new FragmentShader(
      gl,
      `#version 300 es
      precision highp float;
      precision highp int;
      precision highp sampler2D;
      ${isMissingVelocity}
      ${sampleVelocity}
      ${sampleCurvilinear}
      ${sampleField}
      uniform vec4 u_box;
      uniform bool u_shuffle;
      out vec4 color;
      uint hash(uint x) {
        x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu;
        return x ^ (x >> 16);
      }
      void main() {
        vec2 uv = gl_FragCoord.xy / ${SIZE}.0;
        if (u_shuffle) {
          // Particles are not in any spatial order.
          uint h = hash(uint(gl_FragCoord.y) * ${SIZE}u + uint(gl_FragCoord.x));
          uv = vec2(h & 0xffffu, h >> 16) / 65536.0;
        }
        vec2 velocity;
        bool valid = ${isCoarse ? 'sample_field_coarse' : 'sample_field'}(
          radians(mix(u_box.xz, u_box.yw, uv)), velocity);
        color = vec4(velocity * 0.05 + 0.5, valid ? 1.0 : 0.0, 1.0);
      }`
    )
  )
}

function createTarget(gl: WebGL2RenderingContext): WebGLFramebuffer {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, SIZE, SIZE)
  const framebuffer = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0
  )
  return framebuffer
}

test('curvilinear sampling', async () => {
  const gl = createContext()
  gl.getExtension('EXT_color_buffer_float')
  const programs = {
    exact: sampler(gl, false),
    coarse: sampler(gl, true)
  }
  await Promise.all([programs.exact.link(), programs.coarse.link()])
  const framebuffer = createTarget(gl)

  const inner = curvilinearField(coastalCoordinates())
  const full = curvilinearField(coastalCoordinates(991, 310, 0))
  const ocean = oceanField()
  const { west, east, south, north } = inner.grid
  const whole: Box = [west, east, south, north]
  // Bends with the grid: the smallest cells lie along its southern edge.
  const fine: Box = [west, west + 0.4, south, south + 0.3]
  const cases: [string, VelocityField, Box][] = [
    ['no gaps, whole grid', full, whole],
    ['no gaps, small cells', full, fine],
    ['57% missing, whole grid', inner, whole],
    ['nested, ocean view', new NestedVelocityField([inner, ocean]), OCEAN],
    [
      'nested, outside inner grid',
      new NestedVelocityField([inner, ocean]),
      [OCEAN[0], 1, OCEAN[2], OCEAN[3]]
    ],
    ['regular only', ocean, OCEAN]
  ]
  for (const [name, field, box] of cases) {
    const textures = new VelocityFieldTextures(
      gl,
      await CurvilinearLookupBuilder.create(gl)
    )
    textures.setField(field)
    textures.prepare()
    for (const kind of ['exact', 'coarse'] as const) {
      const program = programs[kind]
      report(
        `curvilinear sampling ${kind}, 16.8M: ${name}`,
        measure(gl, () => {
          gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
          gl.viewport(0, 0, SIZE, SIZE)
          program.use()
          textures.bind(program, 0)
          gl.uniform4f(program.getUniformLocation('u_box'), ...box)
          gl.uniform1i(
            program.getUniformLocation('u_shuffle'),
            kind === 'exact' ? 1 : 0
          )
          // Without blending, tiled GPUs only shade the last of these draws.
          gl.enable(gl.BLEND)
          gl.blendFunc(gl.ONE, gl.ONE)
          for (let k = 0; k < DRAWS; k++) gl.drawArrays(gl.TRIANGLES, 0, 3)
          gl.disable(gl.BLEND)
          // Blocks until the offscreen work is done.
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4))
        })
      )
    }
    textures.destruct()
  }
})

function median(samples: number[]) {
  return { total: stats(samples) }
}

const setups: [string, Coordinates][] = [
  ['50 x 50, even cells', evenCoordinates(50, 50)],
  ['50 x 50, stretched', coastalCoordinates(50, 50, 0)],
  ['991 x 310, 57% missing', coastalCoordinates()],
  ['1000 x 1000', coastalCoordinates(1000, 1000, 0)]
]

for (const [name, coordinates] of setups) {
  test(`curvilinear setup ${name}`, async () => {
    const gl = createContext()
    gl.getExtension('EXT_color_buffer_float')
    const builder = await CurvilinearLookupBuilder.create(gl)
    const { nx, ny, lon, lat } = coordinates
    const samples: Record<string, number[]> = {
      grid: [],
      'first locate': [],
      'build, main thread': [],
      'build, with GPU': []
    }
    let peakBytes = 0
    let heldBytes = 0
    for (let run = 0; run < 15; run++) {
      const marks = [performance.now()]
      const grid = new CurvilinearGrid(nx, ny, lon, lat)
      marks.push(performance.now())
      grid.locate(3, 52)
      marks.push(performance.now())
      const textures = builder.build(grid)
      marks.push(performance.now())
      // Read the lookup back, so the GPU has finished drawing it.
      const framebuffer = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        textures.lookup,
        0
      )
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array(4))
      const end = performance.now()
      gl.deleteFramebuffer(framebuffer)
      gl.deleteTexture(textures.lookup)
      gl.deleteTexture(textures.corners)
      heldBytes = 8 * grid.lookupSize ** 2
      peakBytes = 2 * heldBytes
      // The first runs also pay for compiling this code.
      if (run < 3) continue
      samples['grid']!.push(marks[1]! - marks[0]!)
      samples['first locate']!.push(marks[2]! - marks[1]!)
      samples['build, main thread']!.push(marks[3]! - marks[2]!)
      samples['build, with GPU']!.push(end - marks[2]!)
    }
    for (const [step, values] of Object.entries(samples)) {
      report(`curvilinear setup ${name} | ${step}`, median(values))
    }
    const megabytes = (bytes: number) => `${(bytes / 2 ** 20).toFixed(1)} MiB`
    report(`curvilinear setup ${name} | lookup texture`, megabytes(heldBytes))
    report(`curvilinear setup ${name} | lookup peak`, megabytes(peakBytes))
  })
}

/** A Mercator view of a box in degrees. */
function viewOf([west, east, south, north]: Box): GeographicView {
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

test('curvilinear frames', async () => {
  const inner = curvilinearField(coastalCoordinates())
  const { west, east, south, north } = inner.grid
  const nested = new NestedVelocityField([inner, oceanField()])
  const cases: [string, VelocityField, Box][] = [
    ['nested, ocean view', nested, OCEAN],
    ['nested, coast view', nested, [west, east, south, north]],
    ['inner only, coast view', inner, [west, east, south, north]]
  ]
  for (const [name, field, box] of cases) {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      100_000,
      createOptions({ speedFactor: 0.02 })
    )
    await visualiser.initialise(createColormap())
    await visualiser.prepare(mercatorShaderData)
    visualiser.setVelocityField(field, true)
    // Once fields have their own programs, wait for those too.
    await visualiser.prepare(mercatorShaderData)
    visualiser.start()
    const still = viewOf(box)
    report(
      `curvilinear frame 100k: ${name} | static camera`,
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    const moving = { ...still, cameraChanged: true }
    report(
      `curvilinear frame 100k: ${name} | moving camera`,
      measure(gl, () => {
        visualiser.setView(moving)
        visualiser.renderFrame(DT)
      })
    )
    visualiser.destruct()
  }
})
