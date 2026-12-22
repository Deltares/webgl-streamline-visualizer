import { afterEach, expect, test, vi } from 'vite-plus/test'
import { Evented, LngLatBounds, type Map } from 'maplibre-gl'
import { WMSStreamlineLayer } from '@/layer'
import { StreamlineStyle } from '@/render/final'
import { createWebGl2Context } from './utils'
import { createConstantVelocityImage } from './utils/velocity'

afterEach(() => vi.restoreAllMocks())

function setup(
  overlay = false,
  overlayMaxFps?: number,
  maxDisplacement?: number
) {
  const canvas = document.createElement('canvas')
  const container = document.createElement('div')
  container.append(canvas)
  const map = Object.assign(new (class extends Evented {})(), {
    getCanvas: () => canvas,
    getBounds: vi.fn(() => new LngLatBounds([0, 0, 1, 1])),
    isMoving: vi.fn(() => true),
    triggerRepaint: vi.fn()
  })
  const layer = new WMSStreamlineLayer('test', {
    overlay,
    overlayMaxFps,
    maxDisplacement,
    baseUrl: 'https://example.test/wms',
    layer: 'velocity',
    streamlineStyle: StreamlineStyle.ColoredParticles,
    numParticles: 16,
    particleSize: 2,
    speedFactor: 1,
    fadeAmountPerSecond: 1
  })
  const gl = createWebGl2Context()
  const add = () => layer.onAdd(map as unknown as Map, gl)
  add()
  return { map, layer, add }
}

function metadata() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL((input as Request).url)
    if (url.searchParams.get('request') === 'GetLegendGraphic') {
      return Response.json({
        legend: [
          { lowerValue: 0, color: '#000000' },
          { lowerValue: 1, color: '#ffffff' }
        ]
      })
    }
    return Response.json({
      layers: [
        {
          times: ['2020-01-01', '2020-01-02'],
          elevation: { lowerValue: 0, upperValue: 2 }
        }
      ]
    })
  })
}

test('removal releases waiters and layer switches reuse the GPU renderer', async () => {
  const { map, layer, add } = setup()
  const waiting = layer.waitForInitialisation()
  layer.onRemove()
  expect(await waiting).toBe(false)
  add()
  const ready = layer.waitForInitialisation()
  const initialise = vi.spyOn(layer.visualiser!, 'initialise')
  const fetch = metadata()
  const startup = layer.initialise()
  await Promise.resolve()
  expect(fetch).toHaveBeenCalledTimes(2)
  await startup
  expect(await ready).toBe(true)
  await layer.setWmsLayer('https://example.test/wms', 'next')
  expect(initialise).toHaveBeenCalledTimes(1)
  layer.onRemove()
  expect(map.listens('moveend')).toBe(false)
})

test('superseded WMS loads preserve the active loading state and request sea level', async () => {
  const { map, layer } = setup()
  const fetch = metadata()
  await layer.initialise()
  map.isMoving.mockReturnValue(false)
  const end = vi.fn()
  layer.on('end-loading', end)
  const requests: Request[] = []
  const complete: Array<(response: Response) => void> = []
  fetch.mockImplementation(
    input =>
      new Promise(resolve => {
        requests.push(input as Request)
        complete.push(resolve)
      })
  )
  const first = layer.setElevation(0)
  await Promise.resolve()
  expect(new URL(requests[0]!.url).searchParams.get('elevation')).toBe('0')
  const next = layer.setTimeIndex(1)
  expect(requests[0]!.signal.aborted).toBe(true)
  complete[0]!(new Response(null, { status: 500 }))
  await first
  expect(end).not.toHaveBeenCalled()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  complete[1]!(new Response(null, { status: 500 }))
  await next
  expect(log).toHaveBeenCalledOnce()
  expect(end).toHaveBeenCalledOnce()
  layer.onRemove()
})

test('failed startup releases waiters and permits a retry', async () => {
  const { layer } = setup()
  const fetch = metadata()
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
  const ready = layer.waitForInitialisation()
  await expect(layer.initialise()).rejects.toThrow('503')
  expect(await ready).toBe(false)
  await layer.initialise()
  expect(await layer.waitForInitialisation()).toBe(true)
  layer.onRemove()
})

test('overlay follows map visibility and movement without repainting the map', async () => {
  const { layer, map } = setup(true, 30)
  const source = map.getCanvas()
  const canvas = source.nextElementSibling as HTMLCanvasElement
  expect(canvas.width).toBe(source.width)
  expect(canvas.style.pointerEvents).toBe('none')
  metadata()
  await layer.initialise()
  const renderer = layer.visualiser!
  const draw = vi.spyOn(renderer, 'renderFrame').mockImplementation(() => {})
  const state = layer as unknown as { boundingBoxWMS: number[] }
  state.boundingBoxWMS = [0, 0, 100, 100]
  map.triggerRepaint.mockClear()
  let tick!: FrameRequestCallback
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    tick = callback
    return 42
  })
  const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame')
  layer.render()
  map.fire('render')
  expect(canvas.hidden).toBe(false)
  tick(0)
  tick(16)
  expect(draw).toHaveBeenCalledOnce()
  map.fire('move')
  tick(34)
  expect(map.getBounds).toHaveBeenCalledTimes(2)
  expect(draw).toHaveBeenCalledTimes(2)
  expect(map.triggerRepaint).not.toHaveBeenCalled()

  source.width = 480
  map.fire('resize')
  expect(canvas.width).toBe(480)

  // MapLibre omits the layer callback when hidden or outside its zoom range.
  map.fire('render')
  expect(canvas.hidden).toBe(true)
  expect(cancel).toHaveBeenCalledWith(42)
  layer.render()
  map.fire('render')
  expect(canvas.hidden).toBe(false)
  layer.onRemove()
  expect(canvas.parentNode).toBeNull()
  expect(map.listens('render')).toBe(false)
  expect(cancel).toHaveBeenCalledTimes(2)
})

test('overlay layer is removed when MapLibre drops its style, and can be added again', async () => {
  for (const isVisible of [true, false]) {
    const { layer, map, add } = setup(true)
    const canvas = map.getCanvas().nextElementSibling as HTMLCanvasElement
    metadata()
    await layer.initialise()
    if (isVisible) {
      const draw = vi
        .spyOn(layer.visualiser!, 'renderFrame')
        .mockImplementation(() => {})
      const state = layer as unknown as { boundingBoxWMS: number[] }
      state.boundingBoxWMS = [0, 0, 100, 100]
      layer.render()
      map.fire('render')
      await vi.waitFor(() => expect(draw).toHaveBeenCalled())
    }
    // MapLibre does not call onRemove() here.
    Object.assign(map, { style: {} })
    await vi.waitFor(() => expect(canvas.parentNode).toBeNull(), {
      timeout: 3000
    })
    expect(layer.visualiser).toBeNull()
    for (const event of ['render', 'remove', 'move', 'resize', 'movestart', 'moveend']) {
      expect(map.listens(event), event).toBe(false)
    }

    add()
    await layer.initialise()
    expect(await layer.waitForInitialisation()).toBe(true)

    // The style may also be replaced just before the layer is added again.
    const second = map.getCanvas().nextElementSibling as HTMLCanvasElement
    Object.assign(map, { style: {} })
    add()
    expect(second.parentNode).toBeNull()
    await layer.initialise()
    expect(await layer.waitForInitialisation()).toBe(true)
    layer.onRemove()
    layer.onRemove()
    expect(map.listens('moveend')).toBe(false)
  }
})

test('overlay requires a positive finite frame rate', () => {
  expect(() => setup(true, 0)).toThrow(RangeError)
  expect(() => setup(true, Infinity)).toThrow(RangeError)
})

test('passes maxDisplacement to the visualiser, 1 CSS pixel by default', () => {
  expect(setup().layer.visualiser!.options.maxDisplacement).toBe(1)
  expect(setup(false, undefined, 2).layer.visualiser!.options.maxDisplacement).toBe(2)
})

test('passes an automatic trail resolution scale to the visualiser', async () => {
  const { layer, add } = setup()
  metadata()
  await layer.initialise()
  await layer.setVisualiserOptions({ trailResolutionScale: 'auto' })
  layer.onRemove()
  add()
  expect(layer.visualiser!.options.trailResolutionScale).toBe('auto')
})

test('follows a device pixel ratio change without loading a velocity field', async () => {
  const { layer } = setup()
  metadata()
  await layer.initialise()
  const visualiser = layer.visualiser!
  visualiser.setVelocityImage(createConstantVelocityImage(4, 4, 1, 0), false)
  const { width, height } = visualiser as unknown as { width: number; height: number }
  Object.assign(layer, { boundingBoxWMS: [0, 0, 100, 100], dimensions: [width, height] })
  const internals = visualiser as unknown as { dtMin: number }
  const before = internals.dtMin
  try {
    vi.stubGlobal('devicePixelRatio', 2 * globalThis.devicePixelRatio)
    layer.render()
    expect(internals.dtMin).toBeCloseTo(2 * before, 6)
  } finally {
    vi.unstubAllGlobals()
    layer.onRemove()
  }
})
