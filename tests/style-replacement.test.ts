import { afterEach, expect, test, vi } from 'vite-plus/test'
import { writeArrayBuffer } from 'geotiff'
import type { Map as MapLibreMap, StyleSpecification } from 'maplibre-gl'
import {
  GeographicArrowLayer,
  type GeographicArrowLayerOptions
} from '@/geographic/arrow-layer'
import type { GeographicStreamlineLayer } from '@/geographic/layer'
import { WMSStreamlineLayer } from '@/layer'
import { StreamlineStyle } from '@/render'
import { Colormap } from '@/utils/colormap'
import {
  LONG,
  colormap,
  createField,
  createLayer,
  createMap,
  readPixels,
  settle
} from './utils/map'
import { createSpriteUrl } from './utils/particles'
import { trackResources } from './utils/resources'

// Shaders compile slowly without a GPU.
vi.setConfig({ testTimeout: 60_000 })

afterEach(() => vi.restoreAllMocks())

type Layer =
  | WMSStreamlineLayer
  | GeographicStreamlineLayer
  | GeographicArrowLayer

const blueStyle: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [
    {
      id: 'background',
      type: 'background',
      paint: { 'background-color': '#0000ff' }
    }
  ]
}

/** Serves a WMS layer with a constant velocity, shown in red. */
function mockWms(): void {
  const fetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.hostname !== 'wms.test') return fetch(input, init)
    switch (url.searchParams.get('request')) {
      case 'GetLegendGraphic':
        return Response.json({
          legend: [
            { lowerValue: 0, color: '#ff0000' },
            { lowerValue: 1, color: '#ff0000' }
          ]
        })
      case 'GetMap': {
        const pixel = [200, 200, 0, 255]
        return new Response(
          writeArrayBuffer(
            new Uint8Array([...pixel, ...pixel, ...pixel, ...pixel]),
            {
              width: 2,
              height: 2,
              SamplesPerPixel: 4,
              PhotometricInterpretation: 2,
              ExtraSamples: [2],
              ModelTiepoint: [-1, -1, 0, 0, 0, 0],
              ModelPixelScale: [0.01, 0.01, 0],
              GeographicTypeGeoKey: undefined
            }
          )
        )
      }
      default:
        return Response.json({ layers: [{ times: ['2020-01-01'] }] })
    }
  })
}

function createWmsLayer(spriteUrl?: URL, overlay = false): WMSStreamlineLayer {
  return new WMSStreamlineLayer('test', {
    baseUrl: 'https://wms.test/wms',
    layer: 'velocity',
    streamlineStyle: StreamlineStyle.LightParticlesOnMagnitude,
    numParticles: 16,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 3,
    spriteUrl,
    overlay
  })
}

function createArrowLayer(
  options: GeographicArrowLayerOptions = {}
): GeographicArrowLayer {
  const layer = new GeographicArrowLayer('test', {
    colormap,
    arrowOptions: { spacingPx: 16, minLengthPx: 14, strokeWidthPx: 4 },
    ...options
  })
  layer.setVelocityField(createField())
  return layer
}

const layerTypes = [
  { name: 'WMSStreamlineLayer', create: createWmsLayer as () => Layer },
  {
    name: 'GeographicStreamlineLayer',
    create: (): Layer => createLayer('test')
  },
  { name: 'GeographicArrowLayer', create: (): Layer => createArrowLayer() }
]

async function initialise(layer: Layer): Promise<void> {
  if (layer instanceof WMSStreamlineLayer) await layer.initialise()
  else await layer.waitForInitialisation()
}

function mapContext(map: MapLibreMap): WebGL2RenderingContext {
  return map.painter.context.gl as WebGL2RenderingContext
}

/** Waits until the map shows the red field of the layer. */
async function expectDrawn(map: MapLibreMap): Promise<void> {
  const gl = mapContext(map)
  await vi.waitFor(() => {
    map.redraw()
    const pixels = readPixels(gl)
    let numRed = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i]! > 200 && pixels[i + 2]! < 100) numRed++
    }
    expect(numRed).toBeGreaterThan(100)
  }, LONG)
  expect(gl.getError()).toBe(gl.NO_ERROR)
}

function countListeners(map: MapLibreMap): Record<string, number> {
  const { _listeners } = map as unknown as {
    _listeners: Record<string, unknown[]>
  }
  return Object.fromEntries(
    Object.entries(_listeners)
      .map(([type, listeners]) => [type, listeners.length] as const)
      .filter(([, count]) => count > 0)
  )
}

/** Returns a function that counts the intervals that are still running. */
function trackIntervals(): () => number {
  const set = vi.spyOn(globalThis, 'setInterval')
  const clear = vi.spyOn(globalThis, 'clearInterval')
  return () => {
    const cleared = new Set(clear.mock.calls.map(([id]) => id))
    return set.mock.results.filter(({ value }) => !cleared.has(value)).length
  }
}

for (const { name, create } of layerTypes) {
  for (const isReplaced of [true, false]) {
    const change = isReplaced ? 'a replaced style' : 'setStyle(null)'

    test(`${name} is cleaned up after ${change} and can be added again`, async () => {
      mockWms()
      const map = await createMap()
      await settle(map)
      const gl = mapContext(map)
      const listeners = countListeners(map)
      const countIntervals = trackIntervals()
      const resources = trackResources(gl)

      const layer = create()
      map.addLayer(layer)
      await initialise(layer)
      await expectDrawn(map)
      expect(resources.programs.length).toBeGreaterThan(0)
      expect(countListeners(map)).not.toEqual(listeners)

      map.setStyle(isReplaced ? blueStyle : null, { diff: false })
      await vi.waitFor(() => expect(layer.visualiser).toBeNull(), {
        timeout: 3000
      })
      resources.expectDeleted()
      expect(gl.getError()).toBe(gl.NO_ERROR)
      expect(countListeners(map)).toEqual(listeners)
      expect(countIntervals()).toBe(0)

      // A late onRemove() is harmless.
      layer.onRemove()
      layer.onRemove()

      if (!isReplaced) map.setStyle(blueStyle)
      await map.once('style.load')
      map.redraw()
      expect([...readPixels(gl).subarray(0, 4)]).toEqual([0, 0, 255, 255])
      expect(gl.getError()).toBe(gl.NO_ERROR)

      map.addLayer(layer)
      await initialise(layer)
      await expectDrawn(map)
      map.removeLayer('test')
      expect(countListeners(map)).toEqual(listeners)
      expect(countIntervals()).toBe(0)
    })
  }

  test(`${name} releases everything if its style is replaced during initialisation`, async () => {
    mockWms()
    const map = await createMap()
    await settle(map)
    const gl = mapContext(map)
    const resources = trackResources(gl)
    const layer = create()
    map.addLayer(layer)
    const visualiser = layer.visualiser!
    const start = vi.spyOn(visualiser, 'initialise')
    const initialisation = initialise(layer)
    if (layer instanceof WMSStreamlineLayer) {
      await vi.waitFor(() => expect(start).toHaveBeenCalled(), LONG)
    }
    map.setStyle(blueStyle, { diff: false })
    expect(layer.visualiser).toBeNull()
    await initialisation
    await start.mock.results[0]?.value
    resources.expectDeleted()
    expect(gl.getError()).toBe(gl.NO_ERROR)
  })

  test(`${name} stays on another map if it moves there while its style or map is removed`, async () => {
    mockWms()
    for (const event of ['styledataloading', 'remove'] as const) {
      const [first, second] = [await createMap(), await createMap()]
      const layer = create()
      // Runs before the layer's own listener for the same event, unlike a
      // listener of once(). The clean-up of the test fires `remove` again.
      const moveLayer = () => {
        first.off(event, moveLayer)
        second.addLayer(layer)
      }
      first.on(event, moveLayer)
      first.addLayer(layer)
      await initialise(layer)
      if (event === 'remove') first.remove()
      else first.setStyle(blueStyle, { diff: false })
      expect(layer.visualiser, event).not.toBeNull()
      await initialise(layer)
      await expectDrawn(second)
    }
  })

  test(`${name} is cleaned up when its map is removed`, async () => {
    mockWms()
    const map = await createMap()
    const countIntervals = trackIntervals()
    const layer = create()
    map.addLayer(layer)
    await initialise(layer)
    map.remove()
    expect(layer.visualiser).toBeNull()
    expect(countIntervals()).toBe(0)
    layer.onRemove()
  })

  test(`${name} stays on its map when a style diff is applied`, async () => {
    mockWms()
    const map = await createMap()
    const layer = create()
    map.addLayer(layer)
    await initialise(layer)
    const { style } = map
    const { visualiser } = layer
    map.setStyle(blueStyle)
    await vi.waitFor(
      () =>
        expect(map.getPaintProperty('background', 'background-color')).toBe(
          '#0000ff'
        ),
      LONG
    )
    expect(map.style).toBe(style)
    expect(layer.visualiser).toBe(visualiser)
    await expectDrawn(map)
    // MapLibre calls onRemove() here.
    map.removeLayer('test')
    expect(layer.visualiser).toBeNull()
  })

  test(`${name} releases its previous visualiser if it is added again directly`, async () => {
    mockWms()
    const map = await createMap()
    await settle(map)
    const gl = mapContext(map)
    const countIntervals = trackIntervals()
    const resources = trackResources(gl)
    const layer = create()
    layer.onAdd(map, gl)
    await initialise(layer)
    const listeners = countListeners(map)
    const [buffer] = resources.buffers
    expect(gl.isBuffer(buffer!)).toBe(true)
    layer.onAdd(map, gl)
    expect(gl.isBuffer(buffer!)).toBe(false)
    await initialise(layer)
    expect(countListeners(map)).toEqual(listeners)
    expect(countIntervals()).toBe(1)
    layer.onRemove()
    resources.expectDeleted()
  })
}

test('a layer whose overlay has no WebGL2 context leaves nothing behind', async () => {
  const map = await createMap()
  await settle(map)
  const gl = mapContext(map)
  const listeners = countListeners(map)
  const countIntervals = trackIntervals()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  for (const layer of [
    createWmsLayer(undefined, true),
    createLayer('test', { overlay: true })
  ]) {
    expect(() => layer.onAdd(map, gl)).toThrow('WebGL2 is required')
    expect(countListeners(map)).toEqual(listeners)
    expect(countIntervals()).toBe(0)
  }
})

test('a style that is replaced while the sprite loads leaves no trail texture', async () => {
  mockWms()
  const map = await createMap()
  await settle(map)
  const gl = mapContext(map)
  const resources = trackResources(gl)
  const layer = createWmsLayer(await createSpriteUrl())
  map.addLayer(layer)
  const createBitmap = globalThis.createImageBitmap.bind(globalThis)
  const load = vi
    .spyOn(globalThis, 'createImageBitmap')
    .mockImplementation((...args: unknown[]) => {
      map.setStyle(blueStyle, { diff: false })
      return createBitmap(...(args as Parameters<typeof createBitmap>))
    })
  await layer.initialise()
  expect(load).toHaveBeenCalledOnce()
  expect(layer.visualiser).toBeNull()
  resources.expectDeleted()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

for (const { name, create } of [
  { name: 'GeographicStreamlineLayer', create: () => createLayer('test') },
  { name: 'GeographicArrowLayer', create: createArrowLayer }
]) {
  test(`${name} still uses a caller-owned texture when it is added again after a replaced style`, async () => {
    const map = await createMap()
    const gl = mapContext(map)
    const chunk = createField()
    const field = {
      grid: chunk.grid,
      texture: chunk.createTexture(gl),
      maxVelocity: 20
    }
    const layer = create()
    layer.setVelocityField(field)
    map.addLayer(layer)
    await layer.waitForInitialisation()
    await expectDrawn(map)

    map.setStyle(blueStyle, { diff: false })
    expect(layer.visualiser).toBeNull()
    expect(gl.isTexture(field.texture)).toBe(true)
    await map.once('style.load')
    map.addLayer(layer)
    await layer.waitForInitialisation()
    expect(layer.visualiser!.velocityField).toBe(field)
    await expectDrawn(map)
  })
}

test('an arrow layer keeps the colour map and options that were set on a replaced style', async () => {
  const map = await createMap()
  const green = { r: 0, g: 255, b: 0 }
  const layer = createArrowLayer({
    colormap: new Colormap([0, 20], [green, green])
  })
  map.addLayer(layer)
  layer.setColorMap(colormap)
  layer.setOptions({ headScale: 0.5 })
  map.setStyle(blueStyle, { diff: false })
  expect(layer.visualiser).toBeNull()
  await map.once('style.load')
  map.addLayer(layer)
  expect(layer.visualiser!.options).toMatchObject({
    spacingPx: 16,
    headScale: 0.5
  })
  await expectDrawn(map)
})

test('an arrow layer releases a program that is still being compiled when its style is removed', async () => {
  const map = await createMap()
  await settle(map)
  const gl = mapContext(map)
  // Keep the program compiling until the layer is gone.
  const COMPLETION_STATUS_KHR = 0x91b1
  let isCompiled = false
  const getExtension = gl.getExtension.bind(gl)
  const getProgramParameter = gl.getProgramParameter.bind(gl)
  vi.spyOn(gl, 'getExtension').mockImplementation((name: string) =>
    name === 'KHR_parallel_shader_compile'
      ? { COMPLETION_STATUS_KHR }
      : getExtension(name)
  )
  vi.spyOn(gl, 'getProgramParameter').mockImplementation((program, name) =>
    name === COMPLETION_STATUS_KHR
      ? isCompiled
      : getProgramParameter(program, name)
  )
  const logError = vi.spyOn(console, 'error')
  const resources = trackResources(gl)
  const layer = createArrowLayer()
  // Advance only StyleWatch's interval. Shader linking polls with
  // setTimeout and must remain pending until after the layer is gone.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    map.addLayer(layer)
    map.redraw()
    expect(resources.programs).toHaveLength(1)

    map.setStyle(null)
    vi.advanceTimersByTime(1000)
    expect(layer.visualiser).toBeNull()
  } finally {
    vi.useRealTimers()
  }
  expect(gl.isProgram(resources.programs[0]!)).toBe(true)
  const triggerRepaint = vi.spyOn(map, 'triggerRepaint')
  isCompiled = true
  await vi.waitFor(() => resources.expectDeleted(), LONG)
  expect(triggerRepaint).not.toHaveBeenCalled()
  expect(logError).not.toHaveBeenCalled()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('an arrow layer with invalid options leaves nothing behind', async () => {
  const map = await createMap()
  const listeners = countListeners(map)
  const countIntervals = trackIntervals()
  const layer = createArrowLayer({ arrowOptions: { spacingPx: 0 } })
  expect(() => layer.onAdd(map, mapContext(map))).toThrow('spacingPx')
  expect(countListeners(map)).toEqual(listeners)
  expect(countIntervals()).toBe(0)
})
