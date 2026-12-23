import { VelocityImage } from './velocity-image'

const MAX_DIMENSION = 8192
const MAX_SMALL_STRIP_BYTES = 0x100000 // 1 MiB (20-bit offset limit in DICT)

const TAG_IMAGE_WIDTH = 256
const TAG_IMAGE_LENGTH = 257
const TAG_BITS_PER_SAMPLE = 258
const TAG_COMPRESSION = 259
const TAG_PHOTOMETRIC_INTERPRETATION = 262
const TAG_FILL_ORDER = 266
const TAG_STRIP_OFFSETS = 273
const TAG_SAMPLES_PER_PIXEL = 277
const TAG_ROWS_PER_STRIP = 278
const TAG_STRIP_BYTE_COUNTS = 279
const TAG_PLANAR_CONFIGURATION = 284
const TAG_PREDICTOR = 317
const TAG_TILE_WIDTH = 322
const TAG_TILE_LENGTH = 323
const TAG_TILE_OFFSETS = 324
const TAG_TILE_BYTE_COUNTS = 325
const TAG_EXTRA_SAMPLES = 338
const TAG_SAMPLE_FORMAT = 339
const TAG_MODEL_PIXEL_SCALE = 33550
const TAG_MODEL_TIEPOINT = 33922
const TAG_MODEL_TRANSFORMATION = 34264
const TAG_GEO_KEY_DIRECTORY = 34735
const TAG_GDAL_NODATA = 42113

const TYPE_ASCII = 2
const TYPE_SHORT = 3
const TYPE_LONG = 4
const TYPE_DOUBLE = 12

const TYPE_BYTE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8 // DOUBLE
}

const DICT = new Int32Array(4096) // offset << 12 | length: entries point into the output strip

/**
 * Decodes a TIFF LZW-compressed strip into `out`.
 * Returns the number of bytes written, or a negative error code on bad data.
 * `out` must be the strip's own subarray of at most 1 MiB.
 */
export function lzw(
  src: Uint8Array,
  s: number,
  end: number,
  out: Uint8Array,
  oEnd: number,
  dict: Int32Array = DICT
): number {
  let bits = 0
  let nb = 0
  let width = 9
  let mask = 511
  let next = 258
  let prevO = -1
  let prevL = 0
  let o = 0
  while (o < oEnd) {
    if (nb < width) {
      if (s + 2 < end) {
        if (nb <= 8) {
          bits = (bits << 24) | (src[s]! << 16) | (src[s + 1]! << 8) | src[s + 2]!
          s += 3
          nb += 24
        } else {
          bits = (bits << 16) | (src[s]! << 8) | src[s + 1]!
          s += 2
          nb += 16
        }
      } else if (s + 1 < end) {
        bits = (bits << 16) | (src[s]! << 8) | src[s + 1]!
        s += 2
        nb += 16
      } else if (s < end) {
        bits = (bits << 8) | src[s++]!
        nb += 8
        if (nb < width) return -1
      } else {
        return -1
      }
    }
    nb -= width
    const code = (bits >>> nb) & mask
    if (code > 257) {
      const start = o
      let l: number
      if (code < next) {
        const entry = dict[code]!
        let p = entry >>> 12
        l = entry & 4095
        if (o + l > oEnd) return -2
        if (l <= 4) {
          out[o] = out[p]!
          out[o + 1] = out[p + 1]!
          if (l > 2) {
            out[o + 2] = out[p + 2]!
            if (l > 3) out[o + 3] = out[p + 3]!
          }
          o += l
        } else if (l > 16) {
          out.copyWithin(o, p, p + l)
          o += l
        } else {
          for (const e = p + l; p < e; ) out[o++] = out[p++]!
        }
      } else if (code === next && prevO >= 0) {
        let p = prevO
        l = prevL + 1
        if (o + l > oEnd) return -2
        if (prevL > 16) {
          out.copyWithin(o, p, p + prevL)
          o += prevL
        } else {
          for (const e = p + prevL; p < e; ) out[o++] = out[p++]!
        }
        out[o++] = out[start]!
      } else {
        return -3
      }
      if (prevO >= 0 && next < 4096) {
        dict[next++] = (prevO << 12) | (prevL + 1)
        if (next === mask && width < 12) {
          width++
          mask = (mask << 1) | 1
        }
      }
      prevO = start
      prevL = l
    } else if (code < 256) {
      const start = o
      out[o++] = code
      if (prevO >= 0 && next < 4096) {
        dict[next++] = (prevO << 12) | (prevL + 1)
        if (next === mask && width < 12) {
          width++
          mask = (mask << 1) | 1
        }
      }
      prevO = start
      prevL = 1
    } else if (code === 256) {
      width = 9
      mask = 511
      next = 258
      prevO = -1
    } else {
      break
    }
  }
  return o
}

// Strips over 1 MiB: the offset no longer fits 20 bits.
function lzwLarge(
  src: Uint8Array,
  s: number,
  end: number,
  out: Uint8Array,
  o: number,
  oEnd: number
): number {
  const off = new Int32Array(4096)
  const len = new Int32Array(4096)
  let bits = 0
  let nb = 0
  let width = 9
  let mask = 511
  let next = 258
  let prevO = -1
  let prevL = 0
  while (o < oEnd) {
    while (nb < width) {
      if (s >= end) return -1
      bits = (bits << 8) | src[s++]!
      nb += 8
    }
    nb -= width
    const code = (bits >>> nb) & mask
    if (code === 256) {
      width = 9
      mask = 511
      next = 258
      prevO = -1
      continue
    }
    if (code === 257) break
    const start = o
    let l: number
    if (code < 256) {
      l = 1
      out[o++] = code
    } else if (code < next && code >= 258) {
      const p = off[code]!
      l = len[code]!
      if (o + l > oEnd) return -2
      out.copyWithin(o, p, p + l)
      o += l
    } else if (code === next && prevO >= 0) {
      l = prevL + 1
      if (o + l > oEnd) return -2
      out.copyWithin(o, prevO, prevO + prevL)
      o += prevL
      out[o++] = out[start]!
    } else {
      return -3
    }
    if (prevO >= 0 && next < 4096) {
      off[next] = prevO
      len[next] = prevL + 1
      next++
      if (next === mask && width < 12) {
        width++
        mask = (mask << 1) | 1
      }
    }
    prevO = start
    prevL = l
  }
  return o
}

function resolveValueOffset(
  view: DataView,
  entryPos: number,
  type: number,
  count: number,
  littleEndian: boolean
): number {
  const typeSize = TYPE_BYTE_SIZES[type]
  if (typeSize === undefined) {
    throw new Error(`Unsupported TIFF field type: ${type}.`)
  }
  const totalBytes = count * typeSize
  if (!Number.isSafeInteger(totalBytes) || totalBytes > view.byteLength) {
    throw new Error('TIFF tag value exceeds file bounds.')
  }
  if (totalBytes <= 4) {
    return entryPos + 8
  }
  const valueOffset = view.getUint32(entryPos + 8, littleEndian)
  if (valueOffset > view.byteLength - totalBytes) {
    throw new Error('TIFF tag value offset exceeds file bounds.')
  }
  return valueOffset
}

function readUintArray(
  view: DataView,
  entryPos: number,
  type: number,
  count: number,
  littleEndian: boolean,
  allowLong: boolean
): number[] {
  if (type !== TYPE_SHORT && (!allowLong || type !== TYPE_LONG)) {
    throw new Error(`Unexpected TIFF integer field type: ${type}.`)
  }
  const offset = resolveValueOffset(view, entryPos, type, count, littleEndian)
  const result: number[] = []
  if (type === TYPE_SHORT) {
    for (let i = 0; i < count; i++) {
      result.push(view.getUint16(offset + i * 2, littleEndian))
    }
  } else {
    for (let i = 0; i < count; i++) {
      result.push(view.getUint32(offset + i * 4, littleEndian))
    }
  }
  return result
}

function readSingleUint(
  view: DataView,
  entryPos: number,
  type: number,
  count: number,
  littleEndian: boolean,
  allowLong: boolean
): number {
  if (count !== 1) {
    throw new Error(`Expected single-value TIFF tag, got count ${count}.`)
  }
  return readUintArray(view, entryPos, type, 1, littleEndian, allowLong)[0]!
}

function readDoubleArray(
  view: DataView,
  entryPos: number,
  type: number,
  count: number,
  littleEndian: boolean
): number[] {
  if (type !== TYPE_DOUBLE) {
    throw new Error(`Expected DOUBLE TIFF tag, got type ${type}.`)
  }
  const offset = resolveValueOffset(view, entryPos, type, count, littleEndian)
  const result: number[] = []
  for (let i = 0; i < count; i++) {
    result.push(view.getFloat64(offset + i * 8, littleEndian))
  }
  return result
}

function readAscii(
  bytes: Uint8Array,
  view: DataView,
  entryPos: number,
  type: number,
  count: number,
  littleEndian: boolean
): string {
  if (type !== TYPE_ASCII) {
    throw new Error(`Expected ASCII TIFF tag, got type ${type}.`)
  }
  const offset = resolveValueOffset(view, entryPos, type, count, littleEndian)
  let end = offset + count
  for (let i = offset; i < end; i++) {
    if (bytes[i] === 0) {
      end = i
      break
    }
  }
  let text = ''
  for (let i = offset; i < end; i++) {
    text += String.fromCharCode(bytes[i]!)
  }
  return text
}

function parseNoData(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error('FEWS velocity NoData must be an unsigned 8-bit value.')
  }
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new Error('FEWS velocity NoData must be an unsigned 8-bit value.')
  }
  return value
}

/**
 * Decodes a FEWS `convertVectortoRG=true` classic TIFF (big- or little-endian,
 * uncompressed or LZW, chunky 8-bit RGB or RGBA) into a {@link VelocityImage}.
 */
export function decodeFewsTiff(buffer: ArrayBuffer): VelocityImage {
  const byteLength = buffer.byteLength
  if (byteLength < 8) {
    throw new Error('Invalid TIFF: file is truncated.')
  }

  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)

  let littleEndian: boolean
  if (bytes[0] === 0x49 && bytes[1] === 0x49) {
    littleEndian = true
  } else if (bytes[0] === 0x4d && bytes[1] === 0x4d) {
    littleEndian = false
  } else {
    throw new Error('Invalid TIFF: unrecognized byte-order header.')
  }

  if (view.getUint16(2, littleEndian) !== 42) {
    throw new Error('Invalid TIFF: unsupported magic number (expected classic TIFF 42).')
  }

  const ifdOffset = view.getUint32(4, littleEndian)
  if (ifdOffset < 8 || ifdOffset > byteLength - 2) {
    throw new Error('Invalid TIFF: IFD offset is out of bounds.')
  }

  const entryCount = view.getUint16(ifdOffset, littleEndian)
  const ifdEnd = ifdOffset + 2 + entryCount * 12
  if (entryCount === 0 || ifdEnd > byteLength) {
    throw new Error('Invalid TIFF: IFD extends beyond end of file.')
  }

  let imageWidth: number | undefined
  let imageLength: number | undefined
  let bitsPerSample: number[] | undefined
  let compression = 1
  let photometricInterpretation: number | undefined
  let fillOrder = 1
  let stripOffsets: number[] | undefined
  let samplesPerPixel: number | undefined
  let rowsPerStrip: number | undefined
  let stripByteCounts: number[] | undefined
  let planarConfiguration = 1
  let predictor = 1
  let extraSamples: number[] | undefined
  let sampleFormat: number[] | undefined
  let modelPixelScale: number[] | undefined
  let modelTiepoint: number[] | undefined
  let hasModelTransformation = false
  let geoKeyDirectory: number[] | undefined
  let noDataTag: string | undefined

  for (let i = 0; i < entryCount; i++) {
    const pos = ifdOffset + 2 + i * 12
    const tag = view.getUint16(pos, littleEndian)
    const type = view.getUint16(pos + 2, littleEndian)
    const count = view.getUint32(pos + 4, littleEndian)

    switch (tag) {
      case TAG_IMAGE_WIDTH:
        imageWidth = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_IMAGE_LENGTH:
        imageLength = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_BITS_PER_SAMPLE:
        bitsPerSample = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_COMPRESSION:
        compression = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_PHOTOMETRIC_INTERPRETATION:
        photometricInterpretation = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_FILL_ORDER:
        fillOrder = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_STRIP_OFFSETS:
        stripOffsets = readUintArray(view, pos, type, count, littleEndian, true)
        break
      case TAG_SAMPLES_PER_PIXEL:
        samplesPerPixel = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_ROWS_PER_STRIP:
        rowsPerStrip = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_STRIP_BYTE_COUNTS:
        stripByteCounts = readUintArray(view, pos, type, count, littleEndian, true)
        break
      case TAG_PLANAR_CONFIGURATION:
        planarConfiguration = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_PREDICTOR:
        predictor = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_TILE_WIDTH:
      case TAG_TILE_LENGTH:
      case TAG_TILE_OFFSETS:
      case TAG_TILE_BYTE_COUNTS:
        throw new Error('Tiled TIFFs are not supported for FEWS velocity fields.')
      case TAG_EXTRA_SAMPLES:
        extraSamples = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_SAMPLE_FORMAT:
        sampleFormat = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_MODEL_PIXEL_SCALE:
        modelPixelScale = readDoubleArray(view, pos, type, count, littleEndian)
        break
      case TAG_MODEL_TIEPOINT:
        modelTiepoint = readDoubleArray(view, pos, type, count, littleEndian)
        break
      case TAG_MODEL_TRANSFORMATION:
        hasModelTransformation = true
        break
      case TAG_GEO_KEY_DIRECTORY:
        geoKeyDirectory = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_GDAL_NODATA:
        noDataTag = readAscii(bytes, view, pos, type, count, littleEndian)
        break
      default:
        break
    }
  }

  const modelPixelScaleX = modelPixelScale?.[0]
  const modelPixelScaleY = modelPixelScale?.[1]
  const modelTiepointX = modelTiepoint?.[0]
  const modelTiepointY = modelTiepoint?.[1]

  if (
    bitsPerSample === undefined ||
    imageWidth === undefined ||
    imageLength === undefined ||
    modelPixelScaleX === undefined ||
    modelPixelScaleY === undefined ||
    modelTiepointX === undefined ||
    modelTiepointY === undefined
  ) {
    throw new Error(
      'GeoTIFF metadata does not contain the required velocity field properties.'
    )
  }

  if (
    !Number.isInteger(imageWidth) ||
    !Number.isInteger(imageLength) ||
    imageWidth <= 0 ||
    imageLength <= 0 ||
    imageWidth > MAX_DIMENSION ||
    imageLength > MAX_DIMENSION
  ) {
    throw new Error(
      `FEWS velocity TIFF dimensions (${imageWidth}x${imageLength}) are out of supported range.`
    )
  }

  if (!bitsPerSample.every(numBits => numBits === 8)) {
    throw new Error(
      'Fetched GeoTIFF does not have the expected 8 bits bitdepth per channel.'
    )
  }

  if (
    (samplesPerPixel !== 3 && samplesPerPixel !== 4) ||
    bitsPerSample.length !== samplesPerPixel ||
    photometricInterpretation !== 2 ||
    (sampleFormat !== undefined &&
      (sampleFormat.length !== samplesPerPixel ||
        !sampleFormat.every(format => format === 1))) ||
    (samplesPerPixel === 3 && (extraSamples?.length ?? 0) !== 0) ||
    (samplesPerPixel === 4 &&
      (extraSamples?.length !== 1 || extraSamples[0] !== 2))
  ) {
    throw new Error(
      'Expected FEWS unsigned 8-bit RGB velocity bands (R=U, G=V), optionally with unassociated alpha.'
    )
  }

  if (compression !== 1 && compression !== 5) {
    throw new Error(
      `Unsupported TIFF compression ${compression} (expected 1 uncompressed or 5 LZW).`
    )
  }

  if (planarConfiguration !== 1) {
    throw new Error(
      `Unsupported TIFF PlanarConfiguration ${planarConfiguration} (expected 1 chunky).`
    )
  }

  if (fillOrder !== 1) {
    throw new Error(`Unsupported TIFF FillOrder ${fillOrder} (expected 1).`)
  }

  if (predictor !== 1) {
    throw new Error(`Unsupported TIFF Predictor ${predictor} (expected 1).`)
  }

  if (
    modelTiepoint?.length !== 6 ||
    modelPixelScale?.length !== 3 ||
    !modelTiepoint.every(Number.isFinite) ||
    !modelPixelScale.every(Number.isFinite) ||
    !modelTiepoint.slice(2).every(value => value === 0) ||
    modelPixelScale[2] !== 0 ||
    !Number.isFinite(modelPixelScaleX * 255 + modelTiepointX) ||
    !Number.isFinite(modelPixelScaleY * 255 + modelTiepointY) ||
    hasModelTransformation ||
    (geoKeyDirectory !== undefined && geoKeyDirectory[3] !== 0)
  ) {
    throw new Error(
      'Expected FEWS velocity offsets/scales, not spatial GeoTIFF georeferencing.'
    )
  }

  const noData = noDataTag === undefined ? null : parseNoData(noDataTag)

  const effectiveRowsPerStrip =
    rowsPerStrip === undefined ? imageLength : Math.min(rowsPerStrip, imageLength)
  if (!Number.isInteger(effectiveRowsPerStrip) || effectiveRowsPerStrip <= 0) {
    throw new Error('Invalid TIFF RowsPerStrip.')
  }

  const expectedStrips = Math.ceil(imageLength / effectiveRowsPerStrip)
  if (
    stripOffsets === undefined ||
    stripByteCounts === undefined ||
    stripOffsets.length !== expectedStrips ||
    stripByteCounts.length !== expectedStrips
  ) {
    throw new Error(
      'Invalid TIFF: StripOffsets and StripByteCounts must cover all rows.'
    )
  }

  const rowBytes = imageWidth * samplesPerPixel
  const data = new Uint8Array(rowBytes * imageLength)

  let dstOffset = 0
  let row = 0
  for (let stripIndex = 0; stripIndex < expectedStrips; stripIndex++) {
    const stripOffset = stripOffsets[stripIndex]!
    const stripByteCount = stripByteCounts[stripIndex]!
    if (stripOffset > byteLength || stripByteCount > byteLength - stripOffset) {
      throw new Error(`Invalid TIFF: strip ${stripIndex} exceeds file bounds.`)
    }

    const stripRows = Math.min(effectiveRowsPerStrip, imageLength - row)
    const expectedStripBytes = stripRows * rowBytes

    if (compression === 1) {
      if (stripByteCount < expectedStripBytes) {
        throw new Error(`Invalid TIFF: uncompressed strip ${stripIndex} is truncated.`)
      }
      data.set(
        bytes.subarray(stripOffset, stripOffset + expectedStripBytes),
        dstOffset
      )
    } else if (expectedStripBytes <= MAX_SMALL_STRIP_BYTES) {
      const stripOut = data.subarray(dstOffset, dstOffset + expectedStripBytes)
      const written = lzw(
        bytes,
        stripOffset,
        stripOffset + stripByteCount,
        stripOut,
        expectedStripBytes
      )
      if (written !== expectedStripBytes) {
        throw new Error(
          `Invalid TIFF: LZW decode failed in strip ${stripIndex} (code ${written}).`
        )
      }
    } else {
      const endPos = lzwLarge(
        bytes,
        stripOffset,
        stripOffset + stripByteCount,
        data,
        dstOffset,
        dstOffset + expectedStripBytes
      )
      if (endPos !== dstOffset + expectedStripBytes) {
        throw new Error(
          `Invalid TIFF: LZW decode failed in strip ${stripIndex} (code ${endPos}).`
        )
      }
    }

    dstOffset += expectedStripBytes
    row += stripRows
  }

  if (samplesPerPixel === 4 || noData !== null) {
    for (let i = 0; i < data.length; i += samplesPerPixel) {
      const masked = samplesPerPixel === 4 && data[i + 3] === 0
      const missing =
        noData !== null && (data[i] === noData || data[i + 1] === noData)
      if (masked || missing) {
        data[i] = 255
        data[i + 1] = 255
      }
    }
  }

  return new VelocityImage(
    data,
    imageWidth,
    imageLength,
    modelTiepointX,
    modelTiepointY,
    modelPixelScaleX * 255,
    modelPixelScaleY * 255
  )
}
