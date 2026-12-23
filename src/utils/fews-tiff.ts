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

const DICT = new Int32Array(4097) // offset << 12 | length: entries point into the output strip; index 4096 is scratch

const CODE_WIDTH = new Uint8Array(4097)
const CODE_MASK = new Uint16Array(4097)
for (let i = 0; i <= 4096; i++) {
  let w = 12
  if (i < 511) w = 9
  else if (i < 1023) w = 10
  else if (i < 2047) w = 11
  CODE_WIDTH[i] = w
  CODE_MASK[i] = (1 << w) - 1
}

function copyBytes(out: Uint8Array, o: number, p: number, l: number): void {
  if (l > 16) {
    out.copyWithin(o, p, p + l)
    return
  }
  if (l <= 4) {
    out[o] = out[p]!
    if (l > 1) out[o + 1] = out[p + 1]!
    if (l > 2) out[o + 2] = out[p + 2]!
    if (l > 3) out[o + 3] = out[p + 3]!
    return
  }
  for (let i = 0; i < l; i++) out[o + i] = out[p + i]!
}

interface SmallLzwTarget {
  out: Uint8Array
  oEnd: number
  dict: Int32Array
}

interface LargeLzwTarget {
  out: Uint8Array
  oEnd: number
  off: Int32Array
  len: Int32Array
}

function emitSmallCode(
  code: number,
  next: number,
  prevO: number,
  prevL: number,
  o: number,
  target: SmallLzwTarget
): number {
  const { out, oEnd, dict } = target
  if (code < 256) {
    out[o] = code
    return 1
  }
  if (code < next) {
    const entry = dict[code]!
    const p = entry >>> 12
    const l = entry & 4095
    if (o + l > oEnd) return -2
    copyBytes(out, o, p, l)
    return l
  }
  if (code === next && prevO >= 0) {
    const l = prevL + 1
    if (o + l > oEnd) return -2
    copyBytes(out, o, prevO, prevL)
    out[o + prevL] = out[o]!
    return l
  }
  return -3
}

function emitLargeCode(
  code: number,
  next: number,
  prevO: number,
  prevL: number,
  o: number,
  target: LargeLzwTarget
): number {
  const { out, oEnd, off, len } = target
  if (code < 256) {
    out[o] = code
    return 1
  }
  if (code < next) {
    const p = off[code]!
    const l = len[code]!
    if (o + l > oEnd) return -2
    out.copyWithin(o, p, p + l)
    return l
  }
  if (code === next && prevO >= 0) {
    const l = prevL + 1
    if (o + l > oEnd) return -2
    out.copyWithin(o, prevO, prevO + prevL)
    out[o + prevL] = out[o]!
    return l
  }
  return -3
}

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
  const target: SmallLzwTarget = { out, oEnd, dict }
  let bits = 0
  let nb = 0
  let width = 9
  let mask = 511
  let next = 258
  let prevO = -1
  let prevL = 0
  let o = 0
  while (o < oEnd) {
    if (nb <= 8 && s + 2 < end) {
      bits = (bits << 24) | (src[s]! << 16) | (src[s + 1]! << 8) | src[s + 2]!
      s += 3
      nb += 24
    }
    while (nb < width) {
      if (s >= end) return -1
      bits = (bits << 8) | src[s++]!
      nb += 8
    }
    nb -= width
    const code = (bits >>> nb) & mask
    switch (code) {
      case 256:
        width = 9
        mask = 511
        next = 258
        prevO = -1
        continue
      case 257:
        return o
      default:
        break
    }
    const l = emitSmallCode(code, next, prevO, prevL, o, target)
    if (l < 0) return l
    if (prevO >= 0) {
      dict[next] = (prevO << 12) | (prevL + 1)
      next = Math.min(next + 1, 4096)
      width = CODE_WIDTH[next]!
      mask = CODE_MASK[next]!
    }
    prevO = o
    prevL = l
    o += l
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
  const off = new Int32Array(4097)
  const len = new Int32Array(4097)
  const target: LargeLzwTarget = { out, oEnd, off, len }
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
    switch (code) {
      case 256:
        width = 9
        mask = 511
        next = 258
        prevO = -1
        continue
      case 257:
        return o
      default:
        break
    }
    const l = emitLargeCode(code, next, prevO, prevL, o, target)
    if (l < 0) return l
    if (prevO >= 0) {
      off[next] = prevO
      len[next] = prevL + 1
      next = Math.min(next + 1, 4096)
      width = CODE_WIDTH[next]!
      mask = CODE_MASK[next]!
    }
    prevO = o
    prevL = l
    o += l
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
    text += String.fromCodePoint(bytes[i]!)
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

interface TiffHeader {
  littleEndian: boolean
  ifdOffset: number
  entryCount: number
}

interface ParsedIfdTags {
  imageWidth?: number
  imageLength?: number
  bitsPerSample?: number[]
  compression: number
  photometricInterpretation?: number
  fillOrder: number
  stripOffsets?: number[]
  samplesPerPixel?: number
  rowsPerStrip?: number
  stripByteCounts?: number[]
  planarConfiguration: number
  predictor: number
  extraSamples?: number[]
  sampleFormat?: number[]
  modelPixelScale?: number[]
  modelTiepoint?: number[]
  hasModelTransformation: boolean
  geoKeyDirectory?: number[]
  noDataTag?: string
}

interface ValidatedFewsTiff {
  imageWidth: number
  imageLength: number
  samplesPerPixel: number
  compression: number
  rowsPerStrip: number
  stripOffsets: number[]
  stripByteCounts: number[]
  modelTiepointX: number
  modelTiepointY: number
  modelPixelScaleX: number
  modelPixelScaleY: number
  noData: number | null
}

function parseTiffHeader(
  bytes: Uint8Array,
  view: DataView,
  byteLength: number
): TiffHeader {
  if (byteLength < 8) {
    throw new Error('Invalid TIFF: file is truncated.')
  }

  let littleEndian: boolean
  if (bytes[0] === 0x49 && bytes[1] === 0x49) {
    littleEndian = true
  } else if (bytes[0] === 0x4d && bytes[1] === 0x4d) {
    littleEndian = false
  } else {
    throw new Error('Invalid TIFF: unrecognized byte-order header.')
  }

  if (view.getUint16(2, littleEndian) !== 42) {
    throw new Error(
      'Invalid TIFF: unsupported magic number (expected classic TIFF 42).'
    )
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

  return { littleEndian, ifdOffset, entryCount }
}

function readIfdTags(
  bytes: Uint8Array,
  view: DataView,
  header: TiffHeader
): ParsedIfdTags {
  const { littleEndian, ifdOffset, entryCount } = header
  const tags: ParsedIfdTags = {
    compression: 1,
    fillOrder: 1,
    planarConfiguration: 1,
    predictor: 1,
    hasModelTransformation: false
  }

  for (let i = 0; i < entryCount; i++) {
    const pos = ifdOffset + 2 + i * 12
    const tag = view.getUint16(pos, littleEndian)
    const type = view.getUint16(pos + 2, littleEndian)
    const count = view.getUint32(pos + 4, littleEndian)

    switch (tag) {
      case TAG_IMAGE_WIDTH:
        tags.imageWidth = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_IMAGE_LENGTH:
        tags.imageLength = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_BITS_PER_SAMPLE:
        tags.bitsPerSample = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_COMPRESSION:
        tags.compression = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_PHOTOMETRIC_INTERPRETATION:
        tags.photometricInterpretation = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_FILL_ORDER:
        tags.fillOrder = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_STRIP_OFFSETS:
        tags.stripOffsets = readUintArray(view, pos, type, count, littleEndian, true)
        break
      case TAG_SAMPLES_PER_PIXEL:
        tags.samplesPerPixel = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_ROWS_PER_STRIP:
        tags.rowsPerStrip = readSingleUint(view, pos, type, count, littleEndian, true)
        break
      case TAG_STRIP_BYTE_COUNTS:
        tags.stripByteCounts = readUintArray(view, pos, type, count, littleEndian, true)
        break
      case TAG_PLANAR_CONFIGURATION:
        tags.planarConfiguration = readSingleUint(
          view,
          pos,
          type,
          count,
          littleEndian,
          false
        )
        break
      case TAG_PREDICTOR:
        tags.predictor = readSingleUint(view, pos, type, count, littleEndian, false)
        break
      case TAG_TILE_WIDTH:
      case TAG_TILE_LENGTH:
      case TAG_TILE_OFFSETS:
      case TAG_TILE_BYTE_COUNTS:
        throw new Error('Tiled TIFFs are not supported for FEWS velocity fields.')
      case TAG_EXTRA_SAMPLES:
        tags.extraSamples = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_SAMPLE_FORMAT:
        tags.sampleFormat = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_MODEL_PIXEL_SCALE:
        tags.modelPixelScale = readDoubleArray(view, pos, type, count, littleEndian)
        break
      case TAG_MODEL_TIEPOINT:
        tags.modelTiepoint = readDoubleArray(view, pos, type, count, littleEndian)
        break
      case TAG_MODEL_TRANSFORMATION:
        tags.hasModelTransformation = true
        break
      case TAG_GEO_KEY_DIRECTORY:
        tags.geoKeyDirectory = readUintArray(view, pos, type, count, littleEndian, false)
        break
      case TAG_GDAL_NODATA:
        tags.noDataTag = readAscii(bytes, view, pos, type, count, littleEndian)
        break
      default:
        break
    }
  }

  return tags
}

function validateBandLayout(tags: ParsedIfdTags, bitsPerSample: number[]): number {
  if (!bitsPerSample.every(numBits => numBits === 8)) {
    throw new Error(
      'Fetched GeoTIFF does not have the expected 8 bits bitdepth per channel.'
    )
  }

  const spp = tags.samplesPerPixel
  const validSpp = spp === 3 || spp === 4
  const validSampleFormat =
    tags.sampleFormat === undefined ||
    (tags.sampleFormat.length === spp &&
      tags.sampleFormat.every(format => format === 1))
  const validExtraSamples =
    spp === 3
      ? (tags.extraSamples?.length ?? 0) === 0
      : tags.extraSamples?.length === 1 && tags.extraSamples[0] === 2

  if (
    !validSpp ||
    bitsPerSample.length !== spp ||
    tags.photometricInterpretation !== 2 ||
    !validSampleFormat ||
    !validExtraSamples
  ) {
    throw new Error(
      'Expected FEWS unsigned 8-bit RGB velocity bands (R=U, G=V), optionally with unassociated alpha.'
    )
  }

  return spp
}

function validateEncodingTags(tags: ParsedIfdTags): void {
  if (tags.compression !== 1 && tags.compression !== 5) {
    throw new Error(
      `Unsupported TIFF compression ${tags.compression} (expected 1 uncompressed or 5 LZW).`
    )
  }
  if (tags.planarConfiguration !== 1) {
    throw new Error(
      `Unsupported TIFF PlanarConfiguration ${tags.planarConfiguration} (expected 1 chunky).`
    )
  }
  if (tags.fillOrder !== 1) {
    throw new Error(`Unsupported TIFF FillOrder ${tags.fillOrder} (expected 1).`)
  }
  if (tags.predictor !== 1) {
    throw new Error(`Unsupported TIFF Predictor ${tags.predictor} (expected 1).`)
  }
}

function validateVelocityGeoreferencing(
  tags: ParsedIfdTags,
  modelTiepointX: number,
  modelTiepointY: number,
  modelPixelScaleX: number,
  modelPixelScaleY: number
): void {
  const { modelTiepoint, modelPixelScale, hasModelTransformation, geoKeyDirectory } =
    tags
  const validArrays =
    modelTiepoint?.length === 6 &&
    modelPixelScale?.length === 3 &&
    modelTiepoint.every(Number.isFinite) &&
    modelPixelScale.every(Number.isFinite)
  const validVelocityOnly =
    validArrays &&
    modelTiepoint.slice(2).every(value => value === 0) &&
    modelPixelScale[2] === 0 &&
    Number.isFinite(modelPixelScaleX * 255 + modelTiepointX) &&
    Number.isFinite(modelPixelScaleY * 255 + modelTiepointY)
  const hasSpatialGeo =
    hasModelTransformation ||
    (geoKeyDirectory !== undefined && geoKeyDirectory[3] !== 0)

  if (!validVelocityOnly || hasSpatialGeo) {
    throw new Error(
      'Expected FEWS velocity offsets/scales, not spatial GeoTIFF georeferencing.'
    )
  }
}

function validateFewsMetadata(tags: ParsedIfdTags): ValidatedFewsTiff {
  const { bitsPerSample, imageWidth, imageLength } = tags
  const modelPixelScaleX = tags.modelPixelScale?.[0]
  const modelPixelScaleY = tags.modelPixelScale?.[1]
  const modelTiepointX = tags.modelTiepoint?.[0]
  const modelTiepointY = tags.modelTiepoint?.[1]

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

  const validDim = (n: number): boolean =>
    Number.isInteger(n) && n > 0 && n <= MAX_DIMENSION
  if (!validDim(imageWidth) || !validDim(imageLength)) {
    throw new Error(
      `FEWS velocity TIFF dimensions (${imageWidth}x${imageLength}) are out of supported range.`
    )
  }

  const samplesPerPixel = validateBandLayout(tags, bitsPerSample)
  validateEncodingTags(tags)
  validateVelocityGeoreferencing(
    tags,
    modelTiepointX,
    modelTiepointY,
    modelPixelScaleX,
    modelPixelScaleY
  )

  const noData = tags.noDataTag === undefined ? null : parseNoData(tags.noDataTag)
  const rowsPerStrip =
    tags.rowsPerStrip === undefined
      ? imageLength
      : Math.min(tags.rowsPerStrip, imageLength)
  if (!Number.isInteger(rowsPerStrip) || rowsPerStrip <= 0) {
    throw new Error('Invalid TIFF RowsPerStrip.')
  }

  const expectedStrips = Math.ceil(imageLength / rowsPerStrip)
  if (
    tags.stripOffsets?.length !== expectedStrips ||
    tags.stripByteCounts?.length !== expectedStrips
  ) {
    throw new Error(
      'Invalid TIFF: StripOffsets and StripByteCounts must cover all rows.'
    )
  }

  return {
    imageWidth,
    imageLength,
    samplesPerPixel,
    compression: tags.compression,
    rowsPerStrip,
    stripOffsets: tags.stripOffsets,
    stripByteCounts: tags.stripByteCounts,
    modelTiepointX,
    modelTiepointY,
    modelPixelScaleX,
    modelPixelScaleY,
    noData
  }
}

interface StripDescriptor {
  index: number
  offset: number
  byteCount: number
  expectedBytes: number
}

function decodeSingleStrip(
  bytes: Uint8Array,
  data: Uint8Array,
  dstOffset: number,
  compression: number,
  strip: StripDescriptor
): void {
  const { index, offset, byteCount, expectedBytes } = strip
  if (compression === 1) {
    if (byteCount < expectedBytes) {
      throw new Error(`Invalid TIFF: uncompressed strip ${index} is truncated.`)
    }
    data.set(bytes.subarray(offset, offset + expectedBytes), dstOffset)
    return
  }

  if (expectedBytes <= MAX_SMALL_STRIP_BYTES) {
    const stripOut = data.subarray(dstOffset, dstOffset + expectedBytes)
    const written = lzw(bytes, offset, offset + byteCount, stripOut, expectedBytes)
    if (written !== expectedBytes) {
      throw new Error(
        `Invalid TIFF: LZW decode failed in strip ${index} (code ${written}).`
      )
    }
    return
  }

  const endPos = lzwLarge(
    bytes,
    offset,
    offset + byteCount,
    data,
    dstOffset,
    dstOffset + expectedBytes
  )
  if (endPos !== dstOffset + expectedBytes) {
    throw new Error(
      `Invalid TIFF: LZW decode failed in strip ${index} (code ${endPos}).`
    )
  }
}

function decodeStrips(
  bytes: Uint8Array,
  byteLength: number,
  meta: ValidatedFewsTiff
): Uint8Array {
  const rowBytes = meta.imageWidth * meta.samplesPerPixel
  const data = new Uint8Array(rowBytes * meta.imageLength)
  let dstOffset = 0
  let row = 0

  for (let stripIndex = 0; stripIndex < meta.stripOffsets.length; stripIndex++) {
    const stripOffset = meta.stripOffsets[stripIndex]!
    const stripByteCount = meta.stripByteCounts[stripIndex]!
    if (stripOffset > byteLength || stripByteCount > byteLength - stripOffset) {
      throw new Error(`Invalid TIFF: strip ${stripIndex} exceeds file bounds.`)
    }
    const stripRows = Math.min(meta.rowsPerStrip, meta.imageLength - row)
    const expectedStripBytes = stripRows * rowBytes
    decodeSingleStrip(bytes, data, dstOffset, meta.compression, {
      index: stripIndex,
      offset: stripOffset,
      byteCount: stripByteCount,
      expectedBytes: expectedStripBytes
    })
    dstOffset += expectedStripBytes
    row += stripRows
  }

  return data
}

function applyMissingMask(
  data: Uint8Array,
  samplesPerPixel: number,
  noData: number | null
): void {
  if (samplesPerPixel !== 4 && noData === null) return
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

/**
 * Decodes a FEWS `convertVectortoRG=true` classic TIFF (big- or little-endian,
 * uncompressed or LZW, chunky 8-bit RGB or RGBA) into a {@link VelocityImage}.
 */
export function decodeFewsTiff(buffer: ArrayBuffer): VelocityImage {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const header = parseTiffHeader(bytes, view, buffer.byteLength)
  const tags = readIfdTags(bytes, view, header)
  const meta = validateFewsMetadata(tags)
  const data = decodeStrips(bytes, buffer.byteLength, meta)
  applyMissingMask(data, meta.samplesPerPixel, meta.noData)

  return new VelocityImage(
    data,
    meta.imageWidth,
    meta.imageLength,
    meta.modelTiepointX,
    meta.modelTiepointY,
    meta.modelPixelScaleX * 255,
    meta.modelPixelScaleY * 255
  )
}
