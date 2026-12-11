import * as GeoTIFF from 'geotiff'
import { Map } from 'maplibre-gl'
import './geotiff_benchmark.css'
import 'maplibre-gl/dist/maplibre-gl.css'

export interface GeoTiffBenchmarkResult {
  name: string
  url: string

  downloadMs: number
  downloadBytes: number

  parseMs: number
  readRastersMs: number
  renderMs: number
  totalMs: number

  width: number
  height: number
  samplesPerPixel: number

  bbox: [number, number, number, number]

  imageUrl: string
}

function now(): number {
  return performance.now()
}

function sanitizeForLog(value: unknown): string {
  return String(value).replace(/[\r\n]/g, ' ')
}

/**
 * Convert a GeoTIFF into a PNG data URL.
 *
 * This example visualizes:
 *
 *   - 1-band TIFF: grayscale
 *   - 2-band TIFF: first band as grayscale
 *   - 3+ band TIFF: RGB
 *
 * For FEWS velocity GeoTIFFs, you can replace this function with
 * the velocity U/V -> color conversion used by the streamline visualizer.
 */
function rasterToDataUrl(
  raster: ArrayLike<number>,
  width: number,
  height: number,
  samplesPerPixel: number
): string {
  const canvas = document.createElement('canvas')

  canvas.width = width
  canvas.height = height

  const ctx = canvas.getContext('2d')

  if (!ctx) {
    throw new Error('Could not create 2D canvas context')
  }

  const imageData = ctx.createImageData(width, height)
  const output = imageData.data

  let min = Infinity
  let max = -Infinity

  // Find range for grayscale visualization.
  if (samplesPerPixel === 1 || samplesPerPixel === 2) {
    for (let i = 0; i < width * height; i++) {
      const value = Number(raster[i])

      if (Number.isFinite(value)) {
        min = Math.min(min, value)
        max = Math.max(max, value)
      }
    }
  }

  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    min = 0
    max = 1
  }

  const range = max - min

  for (let i = 0; i < width * height; i++) {
    const outputIndex = i * 4

    if (samplesPerPixel >= 3) {
      // RGB TIFF.
      output[outputIndex] = Number(raster[i]) || 0
      output[outputIndex + 1] = Number(raster[width * height + i]) || 0
      output[outputIndex + 2] = Number(raster[2 * width * height + i]) || 0
    } else {
      // Grayscale TIFF.
      const value = Number(raster[i])

      const normalized = Number.isFinite(value) ? (value - min) / range : 0

      const gray = Math.max(0, Math.min(255, Math.round(normalized * 255)))

      output[outputIndex] = gray
      output[outputIndex + 1] = gray
      output[outputIndex + 2] = gray
    }

    output[outputIndex + 3] = 255
  }

  ctx.putImageData(imageData, 0, 0)

  return canvas.toDataURL('image/png')
}

function getGeoTiffBBox(
  image: GeoTIFF.GeoTIFFImage
): [number, number, number, number] {
  const origin = image.getOrigin()
  const resolution = image.getResolution()

  const width = image.getWidth()
  const height = image.getHeight()

  const [x0 = 0, y0 = 0] = origin
  const [resX = 0, resY = 0] = resolution

  const x1 = x0 + width * resX
  const y1 = y0 + height * resY

  return [
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.max(x0, x1),
    Math.max(y0, y1)
  ]
}

async function loadGeoTiff(
  name: string,
  url: string,
  pool: GeoTIFF.Pool
): Promise<GeoTiffBenchmarkResult> {
  const totalStart = now()

  // ------------------------------------------------------------
  // Download
  // ------------------------------------------------------------

  const downloadStart = now()

  const response = await fetch(url)

  if (!response.ok) {
    throw new Error(`${name}: HTTP ${response.status} ${response.statusText}`)
  }

  console.log('[GeoTIFF] URL:', sanitizeForLog(response.url))
  console.log('[GeoTIFF] status:', response.status)
  console.log(
    '[GeoTIFF] content-type:',
    sanitizeForLog(response.headers.get('content-type'))
  )
  console.log(
    '[GeoTIFF] content-length:',
    sanitizeForLog(response.headers.get('content-length'))
  )

  const arrayBuffer = await response.arrayBuffer()
  const byteLengthText = sanitizeForLog(arrayBuffer.byteLength)

  console.log('[GeoTIFF] bytes:', byteLengthText)

  const downloadMs = now() - downloadStart

  // ------------------------------------------------------------
  // GeoTIFF parsing
  // ------------------------------------------------------------

  const parseStart = now()

  const tiff = await GeoTIFF.fromArrayBuffer(arrayBuffer)

  console.log('[GeoTIFF] fromArrayBuffer OK')

  const image = await tiff.getImage()

  console.log(
    '[GeoTIFF] compression:',
    image.fileDirectory.getValue('Compression')
  )
  console.log('[GeoTIFF] isTiled:', image.isTiled)
  console.log('[GeoTIFF] width:', image.getWidth())
  console.log('[GeoTIFF] height:', image.getHeight())

  console.log('[GeoTIFF] tile width:', image.getTileWidth())

  console.log('[GeoTIFF] tile height:', image.getTileHeight())
  console.log('[GeoTIFF] getImage OK')

  console.log('[GeoTIFF] deferred fields:', image.fileDirectory.deferredFields)

  console.log('[GeoTIFF] deferred arrays:', image.fileDirectory.deferredArrays)

  console.log({
    width: image.getWidth(),
    height: image.getHeight(),
    samplesPerPixel: image.getSamplesPerPixel(),
    isTiled: image.isTiled,
    tileWidth: image.getTileWidth(),
    tileHeight: image.getTileHeight(),
    fileDirectory: image.fileDirectory
  })

  const offsets = await image.fileDirectory.loadValue('StripOffsets')
  const byteCounts = await image.fileDirectory.loadValue('StripByteCounts')

  console.log('[GeoTIFF] RESOLVED STRIP ARRAYS', {
    offsetsType: offsets?.constructor?.name,
    byteCountsType: byteCounts?.constructor?.name,
    offsetsLength: offsets?.length,
    byteCountsLength: byteCounts?.length,
    offsetsFirst10: offsets?.slice?.(0, 10),
    byteCountsFirst10: byteCounts?.slice?.(0, 10)
  })

  const parseMs = now() - parseStart

  const width = image.getWidth()
  const height = image.getHeight()
  const samplesPerPixel = image.getSamplesPerPixel()

  const bbox = getGeoTiffBBox(image)

  // ------------------------------------------------------------
  // Raster decoding
  // ------------------------------------------------------------

  console.log('[GeoTIFF] starting readRasters')

  const readStart = performance.now()

  let raster: GeoTIFF.TypedArray
  try {
    const decoded = await image.readRasters({
      interleave: true,
      pool
    })
    if (!ArrayBuffer.isView(decoded)) {
      throw new TypeError('Expected interleaved typed array from readRasters')
    }
    raster = decoded

    console.log(
      '[GeoTIFF] readRasters OK:',
      (performance.now() - readStart).toFixed(1),
      'ms'
    )

    console.log('[GeoTIFF] raster length:', raster.length)
  } catch (error) {
    console.error(
      '[GeoTIFF] readRasters FAILED after',
      (performance.now() - readStart).toFixed(1),
      'ms',
      error
    )
    throw error
  }

  const readRastersMs = now() - readStart

  // ------------------------------------------------------------
  // Render decoded raster to PNG
  // ------------------------------------------------------------

  const renderStart = now()

  const imageUrl = rasterToDataUrl(raster, width, height, samplesPerPixel)

  const renderMs = now() - renderStart

  const totalMs = now() - totalStart

  const result: GeoTiffBenchmarkResult = {
    name,
    url,

    downloadMs,
    downloadBytes: arrayBuffer.byteLength,

    parseMs,
    readRastersMs,
    renderMs,
    totalMs,

    width,
    height,
    samplesPerPixel,

    bbox,

    imageUrl
  }

  console.table({
    name,
    bytes: arrayBuffer.byteLength,
    resolution: `${width} × ${height}`,
    samplesPerPixel,

    downloadMs: downloadMs.toFixed(1),
    parseMs: parseMs.toFixed(1),
    readRastersMs: readRastersMs.toFixed(1),
    renderMs: renderMs.toFixed(1),
    totalMs: totalMs.toFixed(1)
  })

  return result
}

// -----------------------------------------------------------------------------
// MapLibre
// -----------------------------------------------------------------------------

const map = new Map({
  container: 'map',

  style: {
    version: 8,

    sources: {
      osm: {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256
      }
    },

    layers: [
      {
        id: 'osm',
        type: 'raster',
        source: 'osm'
      }
    ]
  },

  center: [45.0792, 23.8859], // Saudi Arabia
  zoom: 5
})

const pool = new GeoTIFF.Pool()

function addGeoTiffToMap(
  result: GeoTiffBenchmarkResult,
  sourceId: string,
  layerId: string
) {
  const [minX, minY, maxX, maxY] = result.bbox

  /*
   * MapLibre ImageSource expects coordinates in:
   *
   * top-left
   * top-right
   * bottom-right
   * bottom-left
   *
   * This assumes the GeoTIFF coordinates are geographic lon/lat.
   *
   * If FEWS returns another CRS, transform the coordinates before
   * passing them to MapLibre.
   */
  const coordinates: [
    [number, number],
    [number, number],
    [number, number],
    [number, number]
  ] = [
    [minX, maxY],
    [maxX, maxY],
    [maxX, minY],
    [minX, minY]
  ]

  map.addSource(sourceId, {
    type: 'image',
    url: result.imageUrl,
    coordinates
  })

  map.addLayer({
    id: layerId,
    type: 'raster',
    source: sourceId,

    paint: {
      'raster-opacity': 0.65
    }
  })
}

// -----------------------------------------------------------------------------
// Benchmark
// -----------------------------------------------------------------------------

async function runBenchmark() {
  /*
   * Replace these with the actual FEWS responses.
   *
   * They must represent equivalent data:
   *
   *   striped.tif = strip-organized GeoTIFF
   *   tiled.tif   = tile-organized GeoTIFF
   */
  const stripedUrl = `${import.meta.env.BASE_URL}fews-response-tiled-256.tiff`
  const tiledUrl = `${import.meta.env.BASE_URL}fews-response-tiled-512.tiff`

  // const stripedUrl =
    // 'https://rwsos-dataservices-ont.avi.deltares.nl/wqps/FewsWebServices//wms?request=GetMap&version=1.3&layers=oceanographic_currents_d3d&crs=EPSG%3A3857&time=2026-09-30T10%3A00%3A00Z&width=1027&height=1353&bbox=4250403.731846679%2C1054376.7660210587%2C6213628.40669648%2C3640786.6833255566&format=image%2Ftiff&convertVectortoRG=true&styles=class_currents_kts&useDisplayUnits=true'

  const [striped, tiled] = await Promise.all([
    loadGeoTiff('Tiled GeoTIFF 256', stripedUrl, pool),

    loadGeoTiff('Tiled GeoTIFF 512', tiledUrl, pool)
  ])

  console.log('Striped:', striped)
  console.log('Tiled:', tiled)

  map.once('load', () => {
    addGeoTiffToMap(striped, 'velocity-striped', 'velocity-striped-layer')

    addGeoTiffToMap(tiled, 'velocity-tiled', 'velocity-tiled-layer')

    /*
     * Start with tiled visible.
     */
    map.setLayoutProperty('velocity-striped-layer', 'visibility', 'none')

    map.setLayoutProperty('velocity-tiled-layer', 'visibility', 'visible')

    /*
     * Fit the map to the GeoTIFF.
     */
    const [minX, minY, maxX, maxY] = tiled.bbox

    map.fitBounds(
      [
        [minX, minY],
        [maxX, maxY]
      ],
      {
        padding: 50
      }
    )
  })

  createBenchmarkUI(striped, tiled)
}

// -----------------------------------------------------------------------------
// Benchmark UI
// -----------------------------------------------------------------------------

function createBenchmarkUI(
  striped: GeoTiffBenchmarkResult,
  tiled: GeoTiffBenchmarkResult
) {
  const panel = document.createElement('div')

  panel.style.position = 'absolute'
  panel.style.top = '10px'
  panel.style.left = '10px'
  panel.style.zIndex = '10'
  panel.style.background = 'white'
  panel.style.padding = '12px'
  panel.style.fontFamily = 'monospace'
  panel.style.fontSize = '12px'
  panel.style.boxShadow = '0 2px 8px rgba(0,0,0,0.25)'

  panel.innerHTML = `
    <strong>GeoTIFF benchmark</strong>

    <br><br>

    <button id="show-striped">
      Show striped
    </button>

    <button id="show-tiled">
      Show tiled
    </button>

    <br><br>

    ${formatResult(striped)}

    <br>

    ${formatResult(tiled)}
  `

  document.body.appendChild(panel)

  document.getElementById('show-striped')!.addEventListener('click', () => {
    map.setLayoutProperty('velocity-striped-layer', 'visibility', 'visible')

    map.setLayoutProperty('velocity-tiled-layer', 'visibility', 'none')
  })

  document.getElementById('show-tiled')!.addEventListener('click', () => {
    map.setLayoutProperty('velocity-striped-layer', 'visibility', 'none')

    map.setLayoutProperty('velocity-tiled-layer', 'visibility', 'visible')
  })
}

function formatResult(result: GeoTiffBenchmarkResult): string {
  return `
    <div>
      <strong>${result.name}</strong><br>
      Size:
      ${(result.downloadBytes / 1024 / 1024).toFixed(2)}
      MB<br>

      Resolution:
      ${result.width} × ${result.height}<br>

      Download:
      ${result.downloadMs.toFixed(1)} ms<br>

      Parse:
      ${result.parseMs.toFixed(1)} ms<br>

      readRasters:
      ${result.readRastersMs.toFixed(1)} ms<br>

      Render:
      ${result.renderMs.toFixed(1)} ms<br>

      <strong>
        Total:
        ${result.totalMs.toFixed(1)} ms
      </strong>
    </div>
  `
}

runBenchmark().catch(error => {
  console.error('GeoTIFF benchmark failed:', error)
})
