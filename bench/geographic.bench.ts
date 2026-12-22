import { test } from 'vite-plus/test'
import {
  GeographicStreamlineVisualiser,
  type GeographicView
} from '@/geographic/visualiser'
import { StreamlineStyle } from '@/render'
import type { StreamlineVisualiserOptions } from '@/visualiser'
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
  worldProjection,
  worldSpawnTable
} from './utils'

const MODERATE_SPEED = 0.0418

const cases: [string, number, Partial<StreamlineVisualiserOptions>][] = [
  ['geo 10k LightParticlesOnMagnitude', 10_000, {}],
  ['geo 100k LightParticlesOnMagnitude', 100_000, {}],
  // About 8 pixels per frame at most, against 39 in the other cases.
  ['geo 100k moderate speed', 100_000, { speedFactor: MODERATE_SPEED }],
  [
    'geo 100k MagnitudeColoredParticles',
    100_000,
    { style: StreamlineStyle.MagnitudeColoredParticles }
  ],
  ['geo 500k LightParticlesOnMagnitude', 500_000, {}],
  ['geo 500k moderate speed', 500_000, { speedFactor: MODERATE_SPEED }],
  ['geo 100k boundaryOverlay', 100_000, { boundaryOverlay: true }]
]

for (const [name, numParticles, options] of cases) {
  test(name, async () => {
    const gl = createContext()
    const visualiser = new GeographicStreamlineVisualiser(
      gl,
      WIDTH,
      HEIGHT,
      numParticles,
      createOptions({ speedExponent: 1, ...options })
    )
    await visualiser.initialise(createColormap())
    await visualiser.prepare(mercatorShaderData)
    visualiser.setVelocityField(globalLandField(), true)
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
      `${name} | static camera`,
      measure(gl, () => {
        visualiser.setView(still)
        visualiser.renderFrame(DT)
      })
    )
    report(
      `${name} | moving camera`,
      measure(gl, i => {
        visualiser.setView(view(true, (i % 50) * 0.001))
        visualiser.renderFrame(DT)
      })
    )
    visualiser.destruct()
  })
}
