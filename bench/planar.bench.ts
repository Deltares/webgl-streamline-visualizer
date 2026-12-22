import { test } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import {
  StreamlineVisualiser,
  type StreamlineVisualiserOptions
} from '@/visualiser'
import {
  DT,
  HEIGHT,
  WIDTH,
  createColormap,
  createContext,
  createOptions,
  measure,
  report,
  stats,
  sync,
  vortexImage
} from './utils'

async function createVisualiser(
  numParticles: number,
  options: Partial<StreamlineVisualiserOptions> = {}
) {
  const gl = createContext()
  const visualiser = new StreamlineVisualiser(
    gl,
    WIDTH,
    HEIGHT,
    numParticles,
    createOptions(options)
  )
  await visualiser.initialise(createColormap())
  visualiser.setVelocityImage(vortexImage(512, 288), true)
  visualiser.start()
  return { gl, visualiser }
}

const frameCases: [string, number, Partial<StreamlineVisualiserOptions>][] = [
  ['planar 10k LightParticlesOnMagnitude', 10_000, {}],
  ['planar 100k LightParticlesOnMagnitude', 100_000, {}],
  // About 7 pixels per frame at most, against 5 in the other cases.
  ['planar 100k moderate speed', 100_000, { speedFactor: 0.32 }],
  [
    'planar 100k MagnitudeColoredParticles',
    100_000,
    { style: StreamlineStyle.MagnitudeColoredParticles }
  ],
  ['planar 500k LightParticlesOnMagnitude', 500_000, {}],
  [
    'planar 100k trailResolutionScale=0.5',
    100_000,
    { trailResolutionScale: 0.5 }
  ],
  [
    'planar 100k density+inflow+viewport+boundary',
    100_000,
    {
      adaptiveDensity: true,
      inflowSeeding: true,
      viewportBuffer: true,
      boundaryOverlay: true
    }
  ]
]

for (const [name, numParticles, options] of frameCases) {
  test(name, async () => {
    const { gl, visualiser } = await createVisualiser(numParticles, options)
    report(
      `${name} | renderFrame`,
      measure(gl, () => visualiser.renderFrame(DT))
    )
    visualiser.destruct()
  })
}

test('planar setVelocityImage', async () => {
  const { gl, visualiser } = await createVisualiser(10_000)
  const images = [0, 1, 2, 3].map(phase => vortexImage(512, 288, phase))
  report(
    'planar setVelocityImage 512x288',
    measure(gl, i =>
      visualiser.setVelocityImage(images[i % images.length]!, false)
    )
  )
  report(
    'planar setVelocityImage 512x288 + renderFrame',
    measure(gl, i => {
      visualiser.setVelocityImage(images[i % images.length]!, false)
      visualiser.renderFrame(DT)
    })
  )
  visualiser.destruct()
})

test('planar setVelocityImage 1080p', async () => {
  const { gl, visualiser } = await createVisualiser(10_000)
  const images = [0, 1].map(phase => vortexImage(1920, 1080, phase))
  report(
    'planar setVelocityImage 1920x1080',
    measure(gl, i =>
      visualiser.setVelocityImage(images[i % images.length]!, false)
    )
  )
  visualiser.destruct()
})

test('planar updateOptions', async () => {
  const { gl, visualiser } = await createVisualiser(100_000)
  const update = (i: number) =>
    visualiser.updateOptions({ speedFactor: 0.2 + (i % 2) * 0.05 })
  // The first calls compile shaders.
  for (let i = 0; i < 5; i++) await update(i)
  // Time batches of calls, as measure() does; updateOptions is async.
  const times: number[] = []
  for (let batch = 0; batch < 12; batch++) {
    const start = performance.now()
    for (let i = 0; i < 25; i++) {
      await update(i)
      sync(gl)
    }
    times.push((performance.now() - start) / 25)
  }
  report('planar updateOptions speedFactor 100k', { total: stats(times) })
  visualiser.destruct()
})
