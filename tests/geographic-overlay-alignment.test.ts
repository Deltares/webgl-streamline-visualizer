import { expect, test } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import {
  SIZE,
  createLayer,
  createMap,
  readPixels,
  waitForDrawing
} from './utils/map'

test('the overlay stays aligned with the map in Mercator, on the globe, and in between', async () => {
  const map = await createMap()
  // Without visible particles, both layers draw the same shape: one into the
  // map and one into the overlay.
  const visualiserOptions = {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 3,
    maxDisplacement: 1,
    maxAge: 2,
    particleOverlayOpacity: 0
  }
  const reference = createLayer('reference', { visualiserOptions })
  const layer = createLayer('wind', {
    visualiserOptions,
    overlay: true,
    overlayMaxFps: 0.01
  })
  map.addLayer(reference)
  map.addLayer(layer)

  const check = async (projection: string, zooms: number[]) => {
    map.setProjection({ type: projection as 'mercator' })
    for (const zoom of zooms) {
      map.jumpTo({ center: [0, 0], zoom, bearing: 0, pitch: 0 })
      map.redraw()
      await waitForDrawing(map, reference, layer)
      const span = 60 / 2 ** zoom
      for (const [x, y, bearing, pitch, dz] of [
        [0, 0, 1, 0, 0],
        [0.5, 0.2, 0, 0, 0],
        [-0.3, 0.4, 40, 0, 0.05],
        [0.1, -0.4, 200, 45, -0.05]
      ] as const) {
        map.jumpTo({
          center: [x * span, y * span],
          zoom: zoom + dz,
          bearing,
          pitch
        })
        let mapPixels!: Uint8Array
        let overlayPixels!: Uint8Array
        map.once('render', () => {
          mapPixels = readPixels(map.painter.context.gl)
          overlayPixels = readPixels(layer.context!)
        })
        map.redraw()
        let covered = 0
        let different = 0
        for (let i = 0; i < mapPixels.length; i += 4) {
          // The map is white, and the field red.
          const inMap = mapPixels[i]! > 128 && mapPixels[i + 1]! < 128
          const inOverlay = overlayPixels[i + 3]! > 128
          if (inMap) covered++
          if (inMap !== inOverlay) different++
        }
        const label = `${projection} ${zoom} ${bearing}`
        expect(covered, label).toBeGreaterThan(0.01 * SIZE * SIZE)
        expect(covered, label).toBeLessThan(0.95 * SIZE * SIZE)
        expect(different, label).toBe(0)
      }
    }
  }
  await check('mercator', [2, 5])
  await check('globe', [1, 11.5, 13])
  expect(layer.context!.getError()).toBe(WebGL2RenderingContext.NO_ERROR)
}, 90_000)
