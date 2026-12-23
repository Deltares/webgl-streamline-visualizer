import { describe, expect, test } from 'vite-plus/test'
import { decodeFewsTiff, lzw } from '@/utils/fews-tiff'
import type { VelocityImage } from '@/utils/velocity-image'
import { createWebGl2Context, readTexture } from './utils'
import { buildTiff, encodeLzw } from './utils/tiff'

function readImageRgba(image: VelocityImage): Uint8Array {
  const gl = createWebGl2Context()
  const texture = image.toTexture(gl, false)
  const pixels = readTexture(gl, texture, image.width, image.height)
  expect(gl.getError()).toBe(gl.NO_ERROR)
  gl.deleteTexture(texture)
  return pixels
}

function makePatternRgba(width: number, height: number): Uint8Array {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      data[i] = (x * 7 + y * 13) & 0xff
      data[i + 1] = (x * 11 + y * 5) & 0xff
      data[i + 2] = 0
      data[i + 3] = 255
    }
  }
  return data
}

describe('FEWS TIFF/LZW reader', () => {
  test('decodes big-endian LZW RGBA with 1 row per strip (FEWS WMS format)', () => {
    const width = 37
    const height = 29
    const data = makePatternRgba(width, height)
    const buffer = buildTiff({
      data,
      width,
      height,
      littleEndian: false,
      compression: 5,
      rowsPerStrip: 1,
      samplesPerPixel: 4,
      extraSamples: [2],
      modelTiepoint: [-2.5, -1.5, 0, 0, 0, 0],
      modelPixelScale: [0.02, 0.01, 0]
    })

    const image = decodeFewsTiff(buffer)
    expect(image.width).toBe(width)
    expect(image.height).toBe(height)
    expect(image.uOffset).toBe(-2.5)
    expect(image.vOffset).toBe(-1.5)
    expect(image.uScale).toBeCloseTo(0.02 * 255)
    expect(image.vScale).toBeCloseTo(0.01 * 255)
    expect(readImageRgba(image)).toEqual(data)
  })

  test('decodes multi-row LZW strips with a shorter final strip and full 4096-code dictionary', () => {
    // 16 rows/strip across 37 rows => strips of 16, 16, and 5 rows.
    // Pseudo-random data ensures > 4096 dictionary entries per 16-row strip,
    // exercising 9->10->11->12-bit early-change transitions and dictionary clears.
    const width = 128
    const height = 37
    const data = new Uint8Array(width * height * 4)
    let state = 0x12345678
    for (let i = 0; i < data.length; i += 4) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      data[i] = (state >>> 24) & 0xff
      data[i + 1] = (state >>> 16) & 0xff
      data[i + 2] = (state >>> 8) & 0xff
      data[i + 3] = 255
    }

    for (const clearOnFull of [true, false]) {
      const buffer = buildTiff({
        data,
        width,
        height,
        littleEndian: false,
        compression: 5,
        rowsPerStrip: 16,
        clearOnFull
      })
      const image = decodeFewsTiff(buffer)
      expect(readImageRgba(image)).toEqual(data)
    }
  })

  test('decodes LZW strips larger than 1 MiB via lzwLarge', () => {
    // 512 x 520 x 4 = 1,064,960 bytes (> 1 MiB = 1,048,576 bytes) in a single strip.
    const width = 512
    const height = 520
    const data = new Uint8Array(width * height * 4)
    for (let i = 0; i < data.length; i += 4) {
      const p = i >>> 2
      data[i] = p & 0xff
      data[i + 1] = (p >>> 8) & 0xff
      data[i + 2] = 0
      data[i + 3] = 255
    }

    const buffer = buildTiff({
      data,
      width,
      height,
      littleEndian: true,
      compression: 5,
      rowsPerStrip: height
    })
    const image = decodeFewsTiff(buffer)
    expect(image.width).toBe(width)
    expect(image.height).toBe(height)
    expect(readImageRgba(image)).toEqual(data)
  })

  test('handles code === next (KwKwK) with long identical runs and 9->10->11->12-bit transitions', () => {
    // Long runs of identical bytes repeatedly trigger the KwKwK (code === next) case
    // and varying runs push through 9, 10, 11, and 12-bit code widths.
    const input = new Uint8Array(20_000)
    input.fill(0x42, 0, 5000)
    input.fill(0x00, 5000, 8000)
    for (let i = 8000; i < 20_000; i++) {
      input[i] = (i * 37 + (i >> 3)) & 0xff
    }

    const encoded = encodeLzw(input, true)
    const out = new Uint8Array(input.length)
    const written = lzw(encoded, 0, encoded.length, out, out.length)
    expect(written).toBe(input.length)
    expect(out).toEqual(input)
  })

  test('decodes little-endian uncompressed RGB without alpha', () => {
    const width = 5
    const height = 3
    const data = new Uint8Array(width * height * 3)
    for (let i = 0; i < data.length; i++) {
      data[i] = (i * 19 + 3) & 0xff
    }

    const buffer = buildTiff({
      data,
      width,
      height,
      littleEndian: true,
      compression: 1,
      samplesPerPixel: 3,
      extraSamples: undefined,
      modelTiepoint: [0, 0, 0, 0, 0, 0],
      modelPixelScale: [1, 1, 0]
    })

    const image = decodeFewsTiff(buffer)
    expect(image.width).toBe(width)
    expect(image.height).toBe(height)
    expect(image.numChannels).toBe(3)
    const rgba = readImageRgba(image)
    for (let p = 0; p < width * height; p++) {
      expect(rgba[p * 4]).toBe(data[p * 3])
      expect(rgba[p * 4 + 1]).toBe(data[p * 3 + 1])
      expect(rgba[p * 4 + 2]).toBe(data[p * 3 + 2])
      expect(rgba[p * 4 + 3]).toBe(255)
    }
  })

  test('masks all-nodata image (all A=0, scale 1, offset 0) and GDAL_NODATA', () => {
    const width = 4
    const height = 4
    const data = new Uint8Array(width * height * 4)
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 10
      data[i + 1] = 20
      data[i + 2] = 0
      data[i + 3] = 0
    }

    const buffer = buildTiff({
      data,
      width,
      height,
      compression: 5,
      rowsPerStrip: 1,
      modelTiepoint: [0, 0, 0, 0, 0, 0],
      modelPixelScale: [1, 1, 0]
    })
    const image = decodeFewsTiff(buffer)
    const rgba = readImageRgba(image)
    for (let i = 0; i < rgba.length; i += 4) {
      expect(rgba[i]).toBe(255)
      expect(rgba[i + 1]).toBe(255)
      expect(rgba[i + 3]).toBe(0)
    }

    // Also test GDAL_NODATA with whitespace padding.
    const noDataBuf = buildTiff({
      data: new Uint8Array([100, 12, 0, 255, 12, 100, 0, 255, 10, 20, 0, 255]),
      width: 3,
      height: 1,
      gdalNoData: ' 100 '
    })
    const masked = decodeFewsTiff(noDataBuf)
    expect(readImageRgba(masked)).toEqual(
      new Uint8Array([255, 255, 0, 255, 255, 255, 0, 255, 10, 20, 0, 255])
    )
  })

  test('rejects unsupported TIFF features, XML errors, truncation, and invalid bounds', () => {
    const pixel = new Uint8Array([10, 20, 0, 255])

    // Predictor 2
    expect(() =>
      decodeFewsTiff(
        buildTiff({ data: pixel, width: 1, height: 1, compression: 5, predictor: 2 })
      )
    ).toThrow(/Predictor/)

    // Deflate (compression 8)
    expect(() =>
      decodeFewsTiff(
        buildTiff({ data: pixel, width: 1, height: 1, compression: 8 })
      )
    ).toThrow(/compression/i)

    // Tiled TIFF
    expect(() =>
      decodeFewsTiff(
        buildTiff({ data: pixel, width: 1, height: 1, tileWidth: 256, tileLength: 256 })
      )
    ).toThrow(/Tiled/)

    // PlanarConfiguration !== 1
    expect(() =>
      decodeFewsTiff(
        buildTiff({ data: pixel, width: 1, height: 1, planarConfiguration: 2 })
      )
    ).toThrow(/PlanarConfiguration/)

    // FillOrder !== 1
    expect(() =>
      decodeFewsTiff(
        buildTiff({ data: pixel, width: 1, height: 1, fillOrder: 2 })
      )
    ).toThrow(/FillOrder/)

    // XML ServiceExceptionReport
    const xml = new TextEncoder().encode(
      '<?xml version="1.0"?><ServiceExceptionReport>Layer not found</ServiceExceptionReport>'
    )
    expect(() => decodeFewsTiff(xml.buffer)).toThrow(/Invalid TIFF/)

    // Truncated header / file
    expect(() => decodeFewsTiff(new ArrayBuffer(4))).toThrow(/truncated/i)
    const valid = buildTiff({ data: pixel, width: 1, height: 1 })
    expect(() => decodeFewsTiff(valid.slice(0, 12))).toThrow(/Invalid TIFF/)

    // BigTIFF (magic 43)
    const bigTiff = new Uint8Array([0x49, 0x49, 43, 0, 8, 0, 0, 0])
    expect(() => decodeFewsTiff(bigTiff.buffer)).toThrow(/magic/i)

    // Dimensions out of range (> 8192 or 0)
    expect(() =>
      decodeFewsTiff(
        buildTiff({
          data: pixel,
          width: 9000,
          height: 1,
          rawStrips: [pixel]
        })
      )
    ).toThrow(/dimensions/)
    expect(() =>
      decodeFewsTiff(
        buildTiff({
          data: pixel,
          width: 0,
          height: 1,
          rawStrips: [pixel]
        })
      )
    ).toThrow(/dimensions/)

    // Out-of-bounds tag value offset
    const corrupted = valid.slice(0)
    const view = new DataView(corrupted)
    const ifdOffset = view.getUint32(4, false)
    const count = view.getUint16(ifdOffset, false)
    for (let i = 0; i < count; i++) {
      const pos = ifdOffset + 2 + i * 12
      if (view.getUint16(pos, false) === 33922) {
        // ModelTiepoint offset pointing past EOF
        view.setUint32(pos + 8, corrupted.byteLength + 100, false)
      }
    }
    expect(() => decodeFewsTiff(corrupted)).toThrow(/bounds/)
  })

  test('fuzz: mutated and truncated LZW strips terminate cleanly without hanging or OOM', () => {
    const width = 32
    const height = 8
    const data = makePatternRgba(width, height)
    const cleanStrip = encodeLzw(data)
    const out = new Uint8Array(data.length)

    // Truncate at every prefix length
    for (let len = 0; len < cleanStrip.length; len++) {
      const res = lzw(cleanStrip, 0, len, out, out.length)
      expect(res).toBeLessThanOrEqual(out.length)
    }

    // Mutate deterministic pseudo-random strips
    let seed = 0xdeadbeef
    const nextByte = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return (seed >>> 24) & 0xff
    }

    for (let trial = 0; trial < 200; trial++) {
      const mutated = cleanStrip.slice()
      const flips = 1 + (nextByte() % 8)
      for (let f = 0; f < flips; f++) {
        const idx = nextByte() % mutated.length
        mutated[idx] = mutated[idx]! ^ (1 << (nextByte() & 7))
      }
      const res = lzw(mutated, 0, mutated.length, out, out.length)
      expect(res).toBeLessThanOrEqual(out.length)
    }

    // Pure random garbage inputs
    for (let trial = 0; trial < 100; trial++) {
      const garbage = new Uint8Array(64)
      for (let i = 0; i < garbage.length; i++) garbage[i] = nextByte()
      const res = lzw(garbage, 0, garbage.length, out, out.length)
      expect(res).toBeLessThanOrEqual(out.length)
    }
  })
})
