// Time from creating a visualiser to its first frame, which is mostly shader compilation.
import { test } from 'vite-plus/test'
import { GeographicStreamlineVisualiser } from '@/geographic/visualiser'
import {
  DT,
  HEIGHT,
  WIDTH,
  createColormap,
  createContext,
  createOptions,
  globalLandField,
  mercatorShaderData,
  report,
  stats,
  sync,
  worldProjection,
  worldSpawnTable
} from './utils'

type Field = Parameters<GeographicStreamlineVisualiser['setVelocityField']>[0]

const RUNS = Number(import.meta.env['VITE_BENCH_STARTUP_RUNS'] ?? 7)

/**
 * Makes every shader unique, so that neither the browser nor the driver can
 * take it from a cache. The extra branch is never taken.
 */
function defeatShaderCaches(gl: WebGL2RenderingContext): void {
  const shaderSource = gl.shaderSource.bind(gl)
  gl.shaderSource = (shader, source) => {
    const isVertex =
      gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.VERTEX_SHADER
    // Every integer from 1 through 2^24 is exactly representable in float32.
    const bits = crypto.getRandomValues(new Uint32Array(1))[0]! >>> 8
    const nonce = `${bits + 1}.0`
    const effect = isVertex ? 'gl_Position = vec4(0.0);' : 'discard;'
    const uniform = isVertex ? 'u_nonce_vertex' : 'u_nonce_fragment'
    shaderSource(
      shader,
      `${source.replace(/void main\(\s*(?:void\s*)?\)/, 'void nonced_main()')}
      uniform highp float ${uniform};
      void main() { nonced_main(); if (${uniform} == ${nonce}) { ${effect} } }`
    )
  }
}

async function measureStartup(name: string, field: Field): Promise<void> {
  const link: number[] = []
  const firstFrame: number[] = []
  for (let run = 0; run < RUNS; run++) {
    const gl = createContext()
    defeatShaderCaches(gl)
    const start = performance.now()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      10_000,
      createOptions()
    )
    await visualiser.initialise(createColormap())
    visualiser.setVelocityField(field, true)
    await visualiser.prepare(mercatorShaderData)
    const linked = performance.now()
    visualiser.start()
    visualiser.setView({
      shaderData: mercatorShaderData,
      projectionData: worldProjection(),
      metresPerPixel: 20_000,
      spawnTable: worldSpawnTable(32),
      worldCopies: [0, 0],
      cameraChanged: true
    })
    visualiser.renderFrame(DT)
    sync(gl)
    link.push(linked - start)
    firstFrame.push(performance.now() - linked)
    visualiser.destruct()
    gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
  report(`startup ${name} | link programs`, { total: stats(link) })
  report(`startup ${name} | first frame`, { total: stats(firstFrame) })
}

test('startup of a regular field', async () => {
  await measureStartup('regular', globalLandField())
})

test('startup of a nested field', async () => {
  const { curvilinearField, coastalCoordinates, oceanField } =
    await import('./curvilinear-fixtures')
  const { NestedVelocityField } = await import('@/geographic/velocity-field')
  await measureStartup(
    'nested',
    new NestedVelocityField([curvilinearField(coastalCoordinates()), oceanField()])
  )
})
