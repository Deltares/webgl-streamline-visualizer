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

/**
 * Encodes bytes using TIFF 6.0 LZW (MSB-first, early change, clear=256, EOI=257).
 */
export function encodeLzw(input: Uint8Array, clearOnFull = true): Uint8Array {
  const out: number[] = []
  let bitBuf = 0
  let bitCount = 0

  const writeCode = (code: number, width: number): void => {
    bitBuf = (bitBuf << width) | code
    bitCount += width
    while (bitCount >= 8) {
      bitCount -= 8
      out.push((bitBuf >>> bitCount) & 0xff)
    }
  }

  let dict = new Map<number, number>()
  let nextCode = 258
  let width = 9

  const reset = (): void => {
    dict = new Map<number, number>()
    nextCode = 258
    width = 9
  }

  writeCode(256, width) // ClearCode

  if (input.length > 0) {
    let prefix = input[0]!
    for (let i = 1; i < input.length; i++) {
      const byte = input[i]!
      const key = (prefix << 8) | byte
      const found = dict.get(key)
      if (found !== undefined) {
        prefix = found
      } else {
        writeCode(prefix, width)
        if (nextCode < 4096) {
          dict.set(key, nextCode++)
          if (nextCode === 512) width = 10
          else if (nextCode === 1024) width = 11
          else if (nextCode === 2048) width = 12
          else if (clearOnFull && nextCode === 4095) {
            writeCode(256, width)
            reset()
          }
        }
        prefix = byte
      }
    }
    writeCode(prefix, width)
  }

  writeCode(257, width) // EOI
  if (bitCount > 0) {
    out.push((bitBuf << (8 - bitCount)) & 0xff)
  }
  return new Uint8Array(out)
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
    bytes[i] = value.charCodeAt(i)
  }
  bytes[value.length] = 0
  return bytes
}

/**
 * Builds a classic TIFF binary buffer for testing.
 */
export function buildTiff(options: SyntheticTiffOptions): ArrayBuffer {
  const le = options.littleEndian ?? false
  const samplesPerPixel = options.samplesPerPixel ?? 4
  const bitsPerSample =
    options.bitsPerSample ?? Array.from({ length: samplesPerPixel }, () => 8)
  const compression = options.compression ?? 1
  const photometric = options.photometricInterpretation ?? 2
  const rowsPerStrip = options.rowsPerStrip ?? options.height
  const extraSamples =
    'extraSamples' in options
      ? options.extraSamples
      : samplesPerPixel === 4
        ? [2]
        : undefined
  const modelTiepoint =
    'modelTiepoint' in options
      ? options.modelTiepoint
      : [-1.63, -1.62, 0, 0, 0, 0]
  const modelPixelScale =
    'modelPixelScale' in options ? options.modelPixelScale : [0.008, 0.012, 0]
  const omit = new Set(options.omitTags ?? [])

  const rowBytes = options.width * samplesPerPixel
  const strips: Uint8Array[] = []
  if (options.rawStrips) {
    strips.push(...options.rawStrips)
  } else {
    const effectiveRows = Math.max(1, rowsPerStrip)
    for (let row = 0; row < options.height; row += effectiveRows) {
      const count = Math.min(effectiveRows, options.height - row)
      const slice = options.data.subarray(
        row * rowBytes,
        (row + count) * rowBytes
      )
      strips.push(
        compression === 5 ? encodeLzw(slice, options.clearOnFull ?? true) : slice
      )
    }
  }

  // Place strip data starting right after the 8-byte TIFF header.
  const stripOffsets: number[] = []
  const stripByteCounts: number[] = []
  let cursor = 8
  for (const strip of strips) {
    stripOffsets.push(cursor)
    stripByteCounts.push(strip.byteLength)
    cursor += strip.byteLength
  }
  // Align IFD to 2-byte boundary.
  if (cursor % 2 !== 0) cursor++
  const ifdOffset = cursor

  const entries: IfdEntry[] = []
  const addShort = (tag: number, values: number[]): void => {
    if (omit.has(tag)) return
    entries.push({ tag, type: 3, count: values.length, bytes: encodeShorts(values, le) })
  }
  const addLong = (tag: number, values: number[]): void => {
    if (omit.has(tag)) return
    entries.push({ tag, type: 4, count: values.length, bytes: encodeLongs(values, le) })
  }
  const addDouble = (tag: number, values: number[]): void => {
    if (omit.has(tag)) return
    entries.push({ tag, type: 12, count: values.length, bytes: encodeDoubles(values, le) })
  }
  const addAscii = (tag: number, value: string): void => {
    if (omit.has(tag)) return
    const bytes = encodeAscii(value)
    entries.push({ tag, type: 2, count: bytes.length, bytes })
  }

  addLong(256, [options.width])
  addLong(257, [options.height])
  addShort(258, bitsPerSample)
  addShort(259, [compression])
  addShort(262, [photometric])
  if (options.fillOrder !== undefined) addShort(266, [options.fillOrder])
  addLong(273, stripOffsets)
  addShort(277, [samplesPerPixel])
  addLong(278, [rowsPerStrip])
  addLong(279, stripByteCounts)
  if (options.planarConfiguration !== undefined) {
    addShort(284, [options.planarConfiguration])
  }
  if (options.predictor !== undefined) addShort(317, [options.predictor])
  if (options.tileWidth !== undefined) addLong(322, [options.tileWidth])
  if (options.tileLength !== undefined) addLong(323, [options.tileLength])
  if (extraSamples && extraSamples.length > 0) addShort(338, extraSamples)
  if (options.sampleFormat !== undefined) addShort(339, options.sampleFormat)
  if (modelPixelScale !== undefined) addDouble(33550, modelPixelScale)
  if (modelTiepoint !== undefined) addDouble(33922, modelTiepoint)
  if (options.modelTransformation !== undefined) {
    addDouble(34264, options.modelTransformation)
  }
  if (options.geoKeyDirectory !== undefined) {
    addShort(34735, options.geoKeyDirectory)
  }
  if (options.gdalNoData !== undefined) addAscii(42113, options.gdalNoData)

  entries.sort((a, b) => a.tag - b.tag)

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

  const totalSize = extraOffset
  const buffer = new ArrayBuffer(totalSize)
  const out = new Uint8Array(buffer)
  const view = new DataView(buffer)

  // Header
  out[0] = le ? 0x49 : 0x4d
  out[1] = le ? 0x49 : 0x4d
  view.setUint16(2, 42, le)
  view.setUint32(4, ifdOffset, le)

  // Strip payloads
  for (let i = 0; i < strips.length; i++) {
    out.set(strips[i]!, stripOffsets[i]!)
  }

  // IFD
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
  view.setUint32(ifdOffset + 2 + entries.length * 12, 0, le) // next IFD = 0

  return buffer
}
