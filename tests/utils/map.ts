import { expect, onTestFinished, vi } from 'vite-plus/test'
import {
  Map as MapLibreMap,
  setWorkerUrl,
  type CustomRenderMethodInput,
  type MapOptions
} from 'maplibre-gl'
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import {
  GeographicStreamlineLayer,
  type GeographicStreamlineLayerOptions
} from '@/geographic/layer'
import { RegularVelocityChunk } from '@/geographic/regular-velocity-chunk'
import { StreamlineStyle } from '@/render'
import { Colormap } from '@/utils/colormap'

setWorkerUrl(maplibreWorkerUrl)

export const SIZE = 128
export const colormap = new Colormap(
  [0, 20],
  [
    { r: 255, g: 0, b: 0 },
    { r: 255, g: 0, b: 0 }
  ]
)

export function createField(): RegularVelocityChunk {
  // Covers longitudes 0..40 and latitudes 0..40, so that its corner at the
  // origin is on screen in every view used here.
  const n = 40
  return RegularVelocityChunk.fromComponents(
    { crs: 'EPSG:4326', nx: n, ny: n, x0: 0.5, y0: 39.5, dx: 1, dy: -1 },
    new Float32Array(n * n).fill(10),
    new Float32Array(n * n).fill(5)
  )
}

export function createLayer(
  id: string,
  options: Partial<GeographicStreamlineLayerOptions> = {}
): GeographicStreamlineLayer {
  const layer = new GeographicStreamlineLayer(id, {
    numParticles: 64,
    colormap,
    visualiserOptions: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 2,
      speedFactor: 0.1,
      fadeAmountPerSecond: 3,
      maxDisplacement: 1,
      maxAge: 2
    },
    ...options
  })
  layer.setVelocityField(createField())
  return layer
}

export async function createMap(options: Partial<MapOptions> = {}): Promise<MapLibreMap> {
  const container = document.createElement('div')
  container.style.cssText = `width:${SIZE}px;height:${SIZE}px`
  document.body.append(container)
  const map = new MapLibreMap({
    container,
    pixelRatio: 1,
    zoom: 2,
    attributionControl: false,
    style: {
      version: 8,
      sources: {},
      layers: [
        {
          id: 'background',
          type: 'background',
          paint: { 'background-color': '#ffffff' }
        }
      ]
    },
    ...options
  })
  onTestFinished(() => {
    map.remove()
    container.remove()
  })
  await map.once('load')
  return map
}

/**
 * The projection data MapLibre passes to custom layers for the current camera.
 * Redraws the map.
 */
export function projectionData(
  map: MapLibreMap
): CustomRenderMethodInput['defaultProjectionData'] {
  let data: CustomRenderMethodInput['defaultProjectionData'] | undefined
  map.addLayer({
    id: 'projection-probe',
    type: 'custom',
    render: (_gl, { defaultProjectionData }) => {
      // MapLibre may reuse its arrays for later frames.
      data = structuredClone(defaultProjectionData)
    }
  })
  map.redraw()
  map.removeLayer('projection-probe')
  if (!data) throw new Error('The map did not draw its custom layers')
  return data
}

export function overlayCanvas(map: MapLibreMap): HTMLCanvasElement {
  return map.getCanvas().nextElementSibling as HTMLCanvasElement
}

/** Shaders compile slowly without a GPU. */
export const LONG = { timeout: 20_000 }

export async function waitForOverlay(map: MapLibreMap): Promise<void> {
  await vi.waitFor(() => {
    const canvases = map.getCanvasContainer().querySelectorAll('canvas')
    expect(canvases).toHaveLength(2)
    expect(canvases[1]!.hidden).toBe(false)
  }, LONG)
}

/**
 * Resolves when the map has not been drawn for a while. This counts animation
 * frames as well as time: on a busy machine, a frame that MapLibre has already
 * requested may take longer than the time.
 */
export async function settle(map: MapLibreMap): Promise<void> {
  let lastRender = performance.now()
  let numFrames = 0
  const onRender = () => {
    lastRender = performance.now()
    numFrames = 0
  }
  map.on('render', onRender)
  while (numFrames < 10 || performance.now() - lastRender < 300) {
    await new Promise(resolve => requestAnimationFrame(resolve))
    numFrames++
  }
  map.off('render', onRender)
}

export const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export async function waitForDrawing(
  map: MapLibreMap,
  ...layers: GeographicStreamlineLayer[]
): Promise<void> {
  for (const layer of layers) {
    await layer.waitForInitialisation()
    const visualiser = layer.visualiser as unknown as {
      programs: { peek(name: string): unknown }
    }
    const variant = map.style.projection!.shaderVariantName
    await vi.waitFor(
      () => expect(visualiser.programs.peek(variant)).not.toBeNull(),
      LONG
    )
  }
}

/** Counts how often a layer draws from now on. */
export function spyOnFrames(layer: GeographicStreamlineLayer) {
  // Clear the earlier calls, if the method was a mock already.
  return vi.spyOn(layer.visualiser!, 'renderFrame').mockClear()
}

export function readPixels(gl: WebGL2RenderingContext): Uint8Array {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  const { drawingBufferWidth: w, drawingBufferHeight: h } = gl
  const pixels = new Uint8Array(4 * w * h)
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  return pixels
}
