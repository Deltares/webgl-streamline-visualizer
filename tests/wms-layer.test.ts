import { afterEach, expect, test, vi } from 'vite-plus/test'
import { Evented, LngLatBounds, type Map } from 'maplibre-gl'
import { WMSStreamlineLayer } from '@/layer'
import { StreamlineStyle } from '@/render/final'
import { createWebGl2Context } from './utils'

afterEach(() => vi.restoreAllMocks())

function setup() {
  const map = Object.assign(new (class extends Evented {})(), {
    getBounds: () => new LngLatBounds([0, 0, 1, 1]),
    isMoving: vi.fn(() => true),
    triggerRepaint: vi.fn()
  })
  const layer = new WMSStreamlineLayer('test', {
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
