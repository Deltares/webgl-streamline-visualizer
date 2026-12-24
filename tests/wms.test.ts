import { afterEach, expect, test, vi } from 'vite-plus/test'
import { fetchGeoTiffVelocityField } from '@/utils/wms'
import { createWebGl2Context, readTexture } from './utils'
import { buildTiff, type SyntheticTiffOptions } from './utils/tiff'

afterEach(() => vi.restoreAllMocks())

function mockTiff(
  data: Uint8Array,
  metadata: Partial<Omit<SyntheticTiffOptions, 'data'>> = {}
): void {
  const samplesPerPixel = metadata.samplesPerPixel ?? 4
  const buffer = buildTiff({
    data,
    width: 1,
    height: data.length / samplesPerPixel,
    ...metadata
  })
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(buffer))
}

const url = new URL('https://example.test/velocity.tiff')

test('decodes the FEWS metadata layout and preserves valid RGBA bytes', async () => {
  const bytes = new Uint8Array([255, 10, 0, 255, 20, 255, 0, 128])
  mockTiff(bytes)
  const image = await fetchGeoTiffVelocityField(url)
  expect([image.width, image.height]).toEqual([1, 2])
  expect(image.uOffset).toBe(-1.63)
  expect(image.vOffset).toBe(-1.62)
  expect(image.uScale).toBeCloseTo(0.008 * 255)
  expect(image.vScale).toBeCloseTo(0.012 * 255)
  const gl = createWebGl2Context()
  const texture = image.toTexture(gl, false)
  expect(readTexture(gl, texture, 1, 2)).toEqual(bytes)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  gl.deleteTexture(texture)
})

test('normalizes transparent pixels and explicit NoData in either component', async () => {
  mockTiff(
    new Uint8Array([
      12, 34, 0, 0, 254, 34, 0, 255, 12, 254, 0, 255, 255, 255, 0, 255, 12, 34,
      0, 255
    ]),
    { gdalNoData: '254' }
  )
  const image = await fetchGeoTiffVelocityField(url)
  const gl = createWebGl2Context()
  const texture = image.toTexture(gl, false)
  expect(readTexture(gl, texture, 1, 5)).toEqual(
    new Uint8Array([
      255, 255, 0, 0, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 12,
      34, 0, 255
    ])
  )
  gl.deleteTexture(texture)
})

test('supports RGB with an odd width and NoData in the V band', async () => {
  mockTiff(new Uint8Array([10, 254, 0, 20, 30, 0]), {
    height: 2,
    samplesPerPixel: 3,
    extraSamples: [],
    gdalNoData: '254'
  })
  const image = await fetchGeoTiffVelocityField(url)
  const gl = createWebGl2Context()
  const texture = image.toTexture(gl, false)
  expect(readTexture(gl, texture, 1, 2)).toEqual(
    new Uint8Array([255, 255, 0, 255, 20, 30, 0, 255])
  )
  expect(gl.getError()).toBe(gl.NO_ERROR)
  gl.deleteTexture(texture)
})

test.each([0, 255])('honors an explicit NoData byte of %i', async noData => {
  mockTiff(new Uint8Array([12, noData, 0, 255]), {
    gdalNoData: String(noData)
  })
  const image = await fetchGeoTiffVelocityField(url)
  const gl = createWebGl2Context()
  const texture = image.toTexture(gl, false)
  expect(readTexture(gl, texture, 1, 1)).toEqual(
    new Uint8Array([255, 255, 0, 255])
  )
  gl.deleteTexture(texture)
})

test.each<Partial<Omit<SyntheticTiffOptions, 'data'>>>([
  { modelTiepoint: [0, 0, 0, 120000, 450000, 0] },
  { modelTiepoint: [0, 0] },
  { modelTiepoint: [NaN, 0, 0, 0, 0, 0] },
  { modelPixelScale: [0.008, Infinity, 0] },
  { modelPixelScale: [0.008, 0.012, 1] },
  { geoKeyDirectory: [1, 1, 0, 1, 1024, 0, 1, 1] },
  { modelTransformation: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }
])('rejects non-FEWS or invalid velocity metadata: %o', async metadata => {
  mockTiff(new Uint8Array([10, 20, 0, 255]), metadata)
  await expect(fetchGeoTiffVelocityField(url)).rejects.toThrow('FEWS velocity')
})

test.each<Partial<Omit<SyntheticTiffOptions, 'data'>>>([
  { photometricInterpretation: 1 },
  { extraSamples: [1] },
  { extraSamples: [0] },
  { sampleFormat: [2, 2, 2, 2] },
  { sampleFormat: [3, 3, 3, 3] },
  { bitsPerSample: [16, 16, 16, 16] },
  { samplesPerPixel: 2, bitsPerSample: [8, 8], extraSamples: [] }
])('rejects unsupported velocity band layouts: %o', async metadata => {
  mockTiff(new Uint8Array([10, 20, 0, 255]), metadata)
  await expect(fetchGeoTiffVelocityField(url)).rejects.toThrow()
})

test.each(['nan', '-1', '256', '1.5', '', '   '])(
  'rejects invalid NoData %s',
  async value => {
    mockTiff(new Uint8Array([10, 20, 0, 255]), { gdalNoData: value })
    await expect(fetchGeoTiffVelocityField(url)).rejects.toThrow('NoData')
  }
)

test('reports HTTP failures before attempting TIFF decoding', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('Unavailable', { status: 503 })
  )
  await expect(fetchGeoTiffVelocityField(url)).rejects.toThrow('503')
})

test('aborts before decoding when the AbortSignal fires after response.arrayBuffer()', async () => {
  const controller = new AbortController()
  const tiff = buildTiff({
    data: new Uint8Array([10, 20, 0, 255]),
    width: 1,
    height: 1
  })
  const response = new Response(tiff)
  const originalArrayBuffer = response.arrayBuffer.bind(response)
  vi.spyOn(response, 'arrayBuffer').mockImplementation(async () => {
    const buf = await originalArrayBuffer()
    controller.abort(new DOMException('Aborted', 'AbortError'))
    return buf
  })
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)

  await expect(
    fetchGeoTiffVelocityField(url, controller.signal)
  ).rejects.toThrow('Aborted')
})
