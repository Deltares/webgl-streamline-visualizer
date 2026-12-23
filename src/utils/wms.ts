import type { GetCapabilitiesResponse } from '@deltares/fews-wms-requests'

import { Color, Colormap } from './colormap'
import { decodeFewsTiff } from './fews-tiff'
import { VelocityImage } from './velocity-image'

export type TransformRequestFunction = (request: Request) => Promise<Request>

/**
 * Fetches a colormap for a WMS layer from the FEWS web services.
 *
 * @param baseUrl base URL of the FEWS WMS service.
 * @param layer layer to obtain the legend for.
 * @returns Colormap fetched from the FEWS WMS service.
 */
export async function fetchWMSColormap(
  baseUrl: string,
  layer: string,
  style?: string,
  colorScaleRange?: [number, number],
  signal?: AbortSignal,
  transformRequest?: TransformRequestFunction
): Promise<Colormap> {
  const url = new URL(baseUrl)
  url.searchParams.append('request', 'GetLegendGraphic')
  url.searchParams.append('format', 'application/json')
  url.searchParams.append('version', '1.3')
  url.searchParams.append('layers', layer)
  if (style) {
    url.searchParams.append('style', style)
  }
  if (colorScaleRange) {
    url.searchParams.append('colorScaleRange', `${colorScaleRange.join(',')}`)
  }

  const request = new Request(url)
  const transformedRequest = (await transformRequest?.(request)) ?? request
  const response = await fetch(new Request(transformedRequest, { signal }))
  if (!response.ok) throw new Error(`WMS GetLegendGraphic failed: ${response.status}`)
  const data = (await response.json()) as {
    legend: { lowerValue: number; color: string }[]
  }

  return new Colormap(
    data.legend.map(entry => entry.lowerValue),
    data.legend.map(entry => Color.fromHex(entry.color))
  )
}

export async function fetchWMSAvailableTimesAndElevations(
  baseUrl: string,
  layerName: string,
  signal?: AbortSignal,
  transformRequest?: TransformRequestFunction
): Promise<{ times: string[]; elevationBounds: [number, number] | null }> {
  const url = new URL(baseUrl)
  url.searchParams.append('request', 'GetCapabilities')
  url.searchParams.append('format', 'application/json')
  url.searchParams.append('version', '1.3')
  url.searchParams.append('layers', layerName)

  const request = new Request(url)
  const transformedRequest = (await transformRequest?.(request)) ?? request
  const response = await fetch(new Request(transformedRequest, { signal }))
  if (!response.ok) throw new Error(`WMS GetCapabilities failed: ${response.status}`)
  const capabilities = (await response.json()) as GetCapabilitiesResponse

  const layer = capabilities.layers?.[0]
  if (!layer) {
    throw new Error('WMS GetCapabilities response contains no layers.')
  }
  if (!layer.times) {
    throw new Error('WMS GetCapabilities response contains no times.')
  }

  const lowerElevation = layer.elevation?.lowerValue
  const upperElevation = layer.elevation?.upperValue
  const elevationBounds: [number, number] | null =
    lowerElevation !== undefined && upperElevation !== undefined
      ? [+lowerElevation, +upperElevation]
      : null

  return {
    times: layer.times,
    elevationBounds: elevationBounds
  }
}

export interface FewsGeoTiffMetadata {
  BitsPerSample?: number[]
  ImageWidth?: number
  ImageLength?: number
  ModelTiepoint?: [number, number, number, number, number, number]
  ModelPixelScale?: [number, number, number]
}

export interface EnsembleSelection {
  ensembleId: string
  ensembleMemberId: string
}

export interface WMSVelocityFieldOptions {
  time: string
  boundingBox: [number, number, number, number]
  width: number
  height: number
  style?: string
  useDisplayUnits?: boolean
  useLastValue?: boolean
  elevation?: number
  ensembleSelection?: EnsembleSelection
}

export async function fetchWMSVelocityField(
  baseUrl: string,
  layer: string,
  options: WMSVelocityFieldOptions,
  signal?: AbortSignal,
  transformRequest?: TransformRequestFunction
): Promise<VelocityImage> {
  const {
    time,
    boundingBox,
    width,
    height,
    style,
    useDisplayUnits,
    useLastValue,
    elevation,
    ensembleSelection
  } = options
  const url = new URL(baseUrl)
  url.searchParams.append('request', 'GetMap')
  url.searchParams.append('version', '1.3')
  url.searchParams.append('layers', layer)
  url.searchParams.append('crs', 'EPSG:3857')
  url.searchParams.append('time', time)
  url.searchParams.append('width', width.toString())
  url.searchParams.append('height', height.toString())
  url.searchParams.append('bbox', `${boundingBox.join(',')}`)
  url.searchParams.append('format', 'image/tiff')
  url.searchParams.append('convertVectortoRG', 'true')
  if (style) {
    url.searchParams.append('styles', style)
  }
  if (useLastValue !== undefined) {
    url.searchParams.append('useLastValue', useLastValue ? 'true' : 'false')
  }
  if (useDisplayUnits !== undefined) {
    url.searchParams.append(
      'useDisplayUnits',
      useDisplayUnits ? 'true' : 'false'
    )
  }
  if (elevation !== undefined) {
    url.searchParams.append('elevation', `${elevation}`)
  }
  if (ensembleSelection !== undefined) {
    url.searchParams.append('ensembleId', ensembleSelection.ensembleId)
    url.searchParams.append('ensembleMemberId', ensembleSelection.ensembleMemberId)
  }

  return fetchGeoTiffVelocityField(url, signal, transformRequest)
}

/**
 * Loads FEWS convertVectortoRG TIFFs, not arbitrary georeferenced rasters.
 * ModelTiepoint stores velocity offsets and ModelPixelScale stores per-byte
 * velocity increments; their remaining entries must be zero.
 */
export async function fetchGeoTiffVelocityField(
  url: URL,
  signal?: AbortSignal,
  transformRequest?: TransformRequestFunction
): Promise<VelocityImage> {
  const request = new Request(url)
  const transformedRequest = (await transformRequest?.(request)) ?? request
  const response = await fetch(new Request(transformedRequest, { signal }))
  if (!response.ok) {
    throw new Error(
      `Fetching velocity GeoTIFF failed: ${response.status} ${response.statusText}`
    )
  }
  const arrayBuffer = await response.arrayBuffer()
  signal?.throwIfAborted()
  return decodeFewsTiff(arrayBuffer)
}
