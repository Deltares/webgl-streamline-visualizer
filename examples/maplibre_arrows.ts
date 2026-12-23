import './maplibre_globe.css'
import 'maplibre-gl/dist/maplibre-gl.css'

import { Map, setWorkerUrl } from 'maplibre-gl'
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'
import { GeographicArrowLayer } from '@/maplibre'
import { createSyntheticWind, createWindColormap } from './synthetic_wind'

setWorkerUrl(maplibreWorkerUrl)

const map = new Map({
  container: 'container',
  style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  center: [10, 45],
  zoom: 2.5
})
await map.once('load')
map.setProjection({ type: 'globe' })

const layer = new GeographicArrowLayer('wind-arrows', {
  colormap: createWindColormap(),
  arrowOptions: {
    spacingPx: 36,
    minLengthPx: 10,
    maxLengthPx: 28,
    strokeWidthPx: 2,
    speedExponent: 0.7,
    minSpeed: 0.5,
    haloColor: 'rgba(255, 255, 255, 0.7)',
    haloWidthPx: 1.5
  }
})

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

const colorSelect = document.getElementById('color-mode') as HTMLSelectElement
colorSelect.addEventListener('change', () => {
  if (colorSelect.value === 'dark') {
    layer.setOptions({
      color: '#0f172a',
      haloColor: 'rgba(255, 255, 255, 0.7)'
    })
  } else if (colorSelect.value === 'light') {
    layer.setOptions({
      color: '#ffffff',
      haloColor: 'rgba(15, 23, 42, 0.65)'
    })
  } else {
    layer.setOptions({
      color: undefined,
      haloColor: 'rgba(255, 255, 255, 0.7)'
    })
  }
})

const lengthSelect = document.getElementById('length-mode') as HTMLSelectElement
lengthSelect.addEventListener('change', () => {
  if (lengthSelect.value === 'fixed') {
    layer.setOptions({ minLengthPx: 20, maxLengthPx: 20 })
  } else {
    layer.setOptions({ minLengthPx: 10, maxLengthPx: 28 })
  }
})

const haloCheckbox = document.getElementById('halo') as HTMLInputElement
haloCheckbox.addEventListener('change', () => {
  layer.setOptions({ haloWidthPx: haloCheckbox.checked ? 1.5 : 0 })
})

const spacingInput = document.getElementById('spacing') as HTMLInputElement
const spacingValue = document.getElementById('spacing-value') as HTMLSpanElement
spacingInput.addEventListener('input', () => {
  const spacingPx = Number(spacingInput.value)
  spacingValue.textContent = String(spacingPx)
  layer.setOptions({ spacingPx })
})

Object.assign(globalThis, { map, layer })
