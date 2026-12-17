import './maplibre_globe.css'
import 'maplibre-gl/dist/maplibre-gl.css'

import { Map, setWorkerUrl } from 'maplibre-gl'
// MapLibre 6 loads its worker from a URL that bundlers cannot see; emit the
// worker module as an asset and point MapLibre to it.
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { GeographicStreamlineLayer, StreamlineStyle } from '@/index'
import { createSyntheticWind, createWindColormap } from './synthetic_wind'

setWorkerUrl(maplibreWorkerUrl)

const map = new Map({
  container: 'container',
  style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  center: [10, 30],
  zoom: 1.5
})
await map.once('load')
map.setProjection({ type: 'globe' })

const layer = new GeographicStreamlineLayer('wind', {
  numParticles: 12000,
  colormap: createWindColormap(),
  visualiserOptions: {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 3,
    speedFactor: 0.015,
    fadeAmountPerSecond: 3,
    maxDisplacement: 1,
    maxAge: 2,
    speedExponent: 0.7,
    particleOverlayOpacity: 0.8
  }
})

// Draw the wind below the labels.
const firstSymbolLayer = map
  .getStyle()
  .layers.find(styleLayer => styleLayer.type === 'symbol')
map.addLayer(layer, firstSymbolLayer?.id)
layer.setVelocityField(createSyntheticWind())

const projectionButton = document.getElementById(
  'projection'
) as HTMLButtonElement
projectionButton.addEventListener('click', () => {
  const isGlobe = map.getProjection()?.type === 'globe'
  map.setProjection({ type: isGlobe ? 'mercator' : 'globe' })
  projectionButton.textContent = isGlobe
    ? 'Switch to globe'
    : 'Switch to Mercator'
})

const styleSelect = document.getElementById('style') as HTMLSelectElement
styleSelect.addEventListener('change', () => {
  const style = Number(styleSelect.value) as StreamlineStyle
  void layer.setVisualiserOptions({
    style,
    particleColor: style === StreamlineStyle.ParticlesOnly ? '#1d3557' : 'black'
  })
})

for (const key of ['adaptiveDensity', 'densityHeatmap'] as const) {
  const input = document.getElementById(key) as HTMLInputElement
  input.addEventListener('change', () => {
    void layer.setVisualiserOptions({ [key]: input.checked })
    if (key === 'densityHeatmap')
      document.getElementById('densityLegend')!.hidden = !input.checked
  })
}

// For debugging from the console.
Object.assign(globalThis, { map, layer })
