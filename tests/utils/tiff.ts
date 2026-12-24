export interface SyntheticTiffOptions {
  data: Uint8Array
  width: number
  height: number
  littleEndian?: boolean
  compression?: number
  rowsPerStrip?: number
  samplesPerPixel?: number
  bitsPerSample?: number[]
  photometricInterpretation?: number
  planarConfiguration?: number
  fillOrder?: number
  predictor?: number
  extraSamples?: number[]
  sampleFormat?: number[]
  modelTiepoint?: number[]
  modelPixelScale?: number[]
  modelTransformation?: number[]
  geoKeyDirectory?: number[]
  gdalNoData?: string
  tileWidth?: number
  tileLength?: number
  clearOnFull?: boolean
  omitTags?: number[]
  rawStrips?: Uint8Array[]
}

class LzwBitWriter {
  private readonly out: number[] = []
  private bitBuf = 0
  private bitCount = 0

  write(code: number, width: number): void {
    this.bitBuf = (this.bitBuf << width) | code
    this.bitCount += width
    while (this.bitCount >= 8) {
      this.bitCount -= 8
      this.out.push((this.bitBuf >>> this.bitCount) & 0xff)
    }
  }

  finish(): Uint8Array {
    if (this.bitCount > 0) {
      this.out.push((this.bitBuf << (8 - this.bitCount)) & 0xff)
    }
    return new Uint8Array(this.out)
  }
}

function encoderWidthForNextCode(nextCode: number): number {
  if (nextCode < 512) return 9
  if (nextCode < 1024) return 10
  if (nextCode < 2048) return 11
  return 12
}

/**
 * Encodes bytes using TIFF 6.0 LZW (MSB-first, early change, clear=256, EOI=257).
 */
export function encodeLzw(input: Uint8Array, clearOnFull = true): Uint8Array {
  const writer = new LzwBitWriter()
  let dict = new Map<number, number>()
  let nextCode = 258
  let width = 9

  writer.write(256, width) // ClearCode

  if (input.length > 0) {
    let prefix = input[0]!
    for (let i = 1; i < input.length; i++) {
      const byte = input[i]!
      const key = (prefix << 8) | byte
      const found = dict.get(key)
      if (found !== undefined) {
        prefix = found
        continue
      }
      writer.write(prefix, width)
      if (nextCode < 4096) {
        dict.set(key, nextCode++)
        width = encoderWidthForNextCode(nextCode)
      }
      if (clearOnFull && nextCode === 4095) {
        writer.write(256, width)
        dict = new Map<number, number>()
        nextCode = 258
        width = 9
      }
      prefix = byte
    }
    writer.write(prefix, width)
  }

  writer.write(257, width) // EOI
  return writer.finish()
}

interface IfdEntry {
  tag: number
  type: number
  count: number
  bytes: Uint8Array
}

function encodeShorts(values: number[], le: boolean): Uint8Array {
  const buf = new ArrayBuffer(values.length * 2)
  const view = new DataView(buf)
  for (let i = 0; i < values.length; i++) {
    view.setUint16(i * 2, values[i]!, le)
  }
  return new Uint8Array(buf)
}

function encodeLongs(values: number[], le: boolean): Uint8Array {
  const buf = new ArrayBuffer(values.length * 4)
  const view = new DataView(buf)
  for (let i = 0; i < values.length; i++) {
    view.setUint32(i * 4, values[i]!, le)
  }
  return new Uint8Array(buf)
}

function encodeDoubles(values: number[], le: boolean): Uint8Array {
  const buf = new ArrayBuffer(values.length * 8)
  const view = new DataView(buf)
  for (let i = 0; i < values.length; i++) {
    view.setFloat64(i * 8, values[i]!, le)
  }
  return new Uint8Array(buf)
}

function encodeAscii(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length + 1)
  for (let i = 0; i < value.length; i++) {
    bytes[i] = value.codePointAt(i) ?? 0
  }
  bytes[value.length] = 0
  return bytes
}

function resolveExtraSamples(
  options: SyntheticTiffOptions,
  samplesPerPixel: number
): number[] | undefined {
  if ('extraSamples' in options) {
    return options.extraSamples
  }
  return samplesPerPixel === 4 ? [2] : undefined
}

function buildStrips(
  options: SyntheticTiffOptions,
  samplesPerPixel: number,
  rowsPerStrip: number,
  compression: number
): Uint8Array[] {
  if (options.rawStrips) {
    return [...options.rawStrips]
  }
  const strips: Uint8Array[] = []
  const rowBytes = options.width * samplesPerPixel
  const effectiveRows = Math.max(1, rowsPerStrip)
  for (let row = 0; row < options.height; row += effectiveRows) {
    const count = Math.min(effectiveRows, options.height - row)
    const slice = options.data.subarray(row * rowBytes, (row + count) * rowBytes)
    strips.push(
      compression === 5 ? encodeLzw(slice, options.clearOnFull ?? true) : slice
    )
  }
  return strips
}

function singleValue(value: number | undefined): number[] | undefined {
  return value === undefined ? undefined : [value]
}

function pushTypedEntry(
  entries: IfdEntry[],
  omit: Set<number>,
  tag: number,
  type: number,
  values: number[] | undefined,
  encode: (values: number[], le: boolean) => Uint8Array,
  le: boolean
): void {
  if (values === undefined || omit.has(tag)) return
  entries.push({ tag, type, count: values.length, bytes: encode(values, le) })
}

function buildIfdEntries(
  options: SyntheticTiffOptions,
  le: boolean,
  samplesPerPixel: number,
  compression: number,
  rowsPerStrip: number,
  stripOffsets: number[],
  stripByteCounts: number[]
): IfdEntry[] {
  const omit = new Set(options.omitTags ?? [])
  const bitsPerSample =
    options.bitsPerSample ?? Array.from({ length: samplesPerPixel }, () => 8)
  const extraSamples = resolveExtraSamples(options, samplesPerPixel)
  const modelTiepoint =
    'modelTiepoint' in options
      ? options.modelTiepoint
      : [-1.63, -1.62, 0, 0, 0, 0]
  const modelPixelScale =
    'modelPixelScale' in options ? options.modelPixelScale : [0.008, 0.012, 0]

  const entries: IfdEntry[] = []
  const addShort = (tag: number, values: number[] | undefined): void =>
    pushTypedEntry(entries, omit, tag, 3, values, encodeShorts, le)
  const addLong = (tag: number, values: number[] | undefined): void =>
    pushTypedEntry(entries, omit, tag, 4, values, encodeLongs, le)
  const addDouble = (tag: number, values: number[] | undefined): void =>
    pushTypedEntry(entries, omit, tag, 12, values, encodeDoubles, le)

  addLong(256, [options.width])
  addLong(257, [options.height])
  addShort(258, bitsPerSample)
  addShort(259, [compression])
  addShort(262, [options.photometricInterpretation ?? 2])
  addShort(266, singleValue(options.fillOrder))
  addLong(273, stripOffsets)
  addShort(277, [samplesPerPixel])
  addLong(278, [rowsPerStrip])
  addLong(279, stripByteCounts)
  addShort(284, singleValue(options.planarConfiguration))
  addShort(317, singleValue(options.predictor))
  addLong(322, singleValue(options.tileWidth))
  addLong(323, singleValue(options.tileLength))
  addShort(338, extraSamples?.length ? extraSamples : undefined)
  addShort(339, options.sampleFormat)
  addDouble(33550, modelPixelScale)
  addDouble(33922, modelTiepoint)
  addDouble(34264, options.modelTransformation)
  addShort(34735, options.geoKeyDirectory)
  if (options.gdalNoData !== undefined && !omit.has(42113)) {
    const bytes = encodeAscii(options.gdalNoData)
    entries.push({ tag: 42113, type: 2, count: bytes.length, bytes })
  }

  entries.sort((a, b) => a.tag - b.tag)
  return entries
}

function writeTiffBuffer(
  le: boolean,
  strips: Uint8Array[],
  stripOffsets: number[],
  ifdOffset: number,
  entries: IfdEntry[]
): ArrayBuffer {
  const ifdSize = 2 + entries.length * 12 + 4
  let extraOffset = ifdOffset + ifdSize
  const extraBlobs: { offset: number; bytes: Uint8Array }[] = []
  for (const entry of entries) {
    if (entry.bytes.byteLength > 4) {
      if (extraOffset % 2 !== 0) extraOffset++
      extraBlobs.push({ offset: extraOffset, bytes: entry.bytes })
      extraOffset += entry.bytes.byteLength
    }
  }

  const buffer = new ArrayBuffer(extraOffset)
  const out = new Uint8Array(buffer)
  const view = new DataView(buffer)

  out[0] = le ? 0x49 : 0x4d
  out[1] = le ? 0x49 : 0x4d
  view.setUint16(2, 42, le)
  view.setUint32(4, ifdOffset, le)

  for (let i = 0; i < strips.length; i++) {
    out.set(strips[i]!, stripOffsets[i]!)
  }

  view.setUint16(ifdOffset, entries.length, le)
  let blobIndex = 0
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const pos = ifdOffset + 2 + i * 12
    view.setUint16(pos, entry.tag, le)
    view.setUint16(pos + 2, entry.type, le)
    view.setUint32(pos + 4, entry.count, le)
    if (entry.bytes.byteLength <= 4) {
      out.set(entry.bytes, pos + 8)
    } else {
      const blob = extraBlobs[blobIndex++]!
      view.setUint32(pos + 8, blob.offset, le)
      out.set(blob.bytes, blob.offset)
    }
  }
  view.setUint32(ifdOffset + 2 + entries.length * 12, 0, le)

  return buffer
}

/**
 * Builds a classic TIFF binary buffer for testing.
 */
export function buildTiff(options: SyntheticTiffOptions): ArrayBuffer {
  const le = options.littleEndian ?? false
  const samplesPerPixel = options.samplesPerPixel ?? 4
  const compression = options.compression ?? 1
  const rowsPerStrip = options.rowsPerStrip ?? options.height
  const strips = buildStrips(options, samplesPerPixel, rowsPerStrip, compression)

  const stripOffsets: number[] = []
  const stripByteCounts: number[] = []
  let cursor = 8
  for (const strip of strips) {
    stripOffsets.push(cursor)
    stripByteCounts.push(strip.byteLength)
    cursor += strip.byteLength
  }
  if (cursor % 2 !== 0) cursor++

  const entries = buildIfdEntries(
    options,
    le,
    samplesPerPixel,
    compression,
    rowsPerStrip,
    stripOffsets,
    stripByteCounts
  )

  return writeTiffBuffer(le, strips, stripOffsets, cursor, entries)
}
