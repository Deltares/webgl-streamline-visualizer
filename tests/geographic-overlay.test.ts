import { afterEach, expect, onTestFinished, test, vi } from 'vite-plus/test'
import type { CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl'
import { GeographicStreamlineVisualiser } from '@/geographic/visualiser'
import { StreamlineStyle } from '@/render'
import {
  LONG,
  SIZE,
  colormap,
  createField,
  createLayer,
  createMap,
  overlayCanvas,
  projectionData,
  readPixels,
  settle,
  spyOnFrames,
  wait,
  waitForDrawing,
  waitForOverlay
} from './utils/map'
import { createSpriteUrl } from './utils/particles'
import { trackResources } from './utils/resources'

// Shaders compile slowly without a GPU.
vi.setConfig({ testTimeout: 60_000 })

afterEach(() => vi.restoreAllMocks())

/**
 * Skips the GPU work, for tests of when frames are drawn: without a GPU, the
 * first frame in every context takes seconds and slows down other tests.
 */
function stubDrawing(): void {
  vi.spyOn(
    GeographicStreamlineVisualiser.prototype,
    'renderFrame'
  ).mockImplementation(() => {})
}

function countResizeListeners(map: MapLibreMap): number {
  const { _listeners } = map as unknown as {
    _listeners: { resize?: unknown[] }
  }
  return _listeners.resize?.length ?? 0
}

test('rejects invalid frame rates', () => {
  for (const name of ['maxFps', 'overlayMaxFps']) {
    for (const fps of [0, -1, Infinity, Number.NaN]) {
      expect(() => createLayer('wind', { [name]: fps })).toThrow(RangeError)
    }
  }
})

test('without the new options, the layer draws in the map and repaints it directly', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind')
  map.addLayer(layer)
  await layer.waitForInitialisation()
  expect(map.getCanvasContainer().querySelectorAll('canvas')).toHaveLength(1)
  expect(layer.context).toBe(map.painter.context.gl)
  // Read before spying: it repaints the map itself.
  const defaultProjectionData = projectionData(map)
  const repaint = vi.spyOn(map, 'triggerRepaint')
  const timer = vi.spyOn(globalThis, 'setTimeout')
  layer.render(layer.context!, {
    shaderData: {
      variantName: 'mercator',
      vertexShaderPrelude: '',
      define: ''
    },
    defaultProjectionData
  } as CustomRenderMethodInput)
  expect(repaint).toHaveBeenCalledOnce()
  expect(timer).not.toHaveBeenCalled()
})

test('a static map emits no render events in overlay mode while particles move', async () => {
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  await waitForDrawing(map, layer)
  await waitForOverlay(map)
  await settle(map)

  const onRender = vi.fn()
  map.on('render', onRender)
  const setView = vi.spyOn(layer.visualiser!, 'setView')
  const frames = spyOnFrames(layer)
  // New data must reach the overlay without redrawing the map either.
  layer.setVelocityField(createField())
  await vi.waitFor(() => expect(frames.mock.calls.length).toBeGreaterThan(5), LONG)
  expect(onRender).not.toHaveBeenCalled()
  expect(setView.mock.calls.every(([view]) => !view.cameraChanged)).toBe(true)
  expect(layer.context!.getError()).toBe(WebGL2RenderingContext.NO_ERROR)
})

test('the overlay draws a new camera with the map, once, despite its frame-rate limit', async () => {
  stubDrawing()
  const map = await createMap()
  // The limit is so low that no frame can come from the overlay's own loop.
  const layer = createLayer('wind', { overlay: true, overlayMaxFps: 0.01 })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  await waitForOverlay(map)
  await settle(map)

  const setView = vi.spyOn(layer.visualiser!, 'setView')
  for (let step = 1; step <= 5; step++) {
    map.jumpTo({ center: [step, step], bearing: step })
    map.redraw()
    expect(setView).toHaveBeenCalledTimes(step)
    const view = setView.mock.lastCall![0]
    expect(view.cameraChanged).toBe(true)
    expect(Array.from(view.projectionData.mainMatrix)).toEqual(
      Array.from(projectionData(map).mainMatrix)
    )
  }
  // The same camera is not drawn again with the map.
  map.redraw()
  expect(setView).toHaveBeenCalledTimes(5)
})

test('the overlay marks the camera as changed in one frame only and copies its matrices', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  await waitForOverlay(map)
  await settle(map)

  const setView = vi.spyOn(layer.visualiser!, 'setView')
  const render = layer.render.bind(layer)
  vi.spyOn(layer, 'render').mockImplementation((gl, args) => {
    render(gl, args)
    // Imitate MapLibre reusing its arrays.
    queueMicrotask(() => {
      args.defaultProjectionData.mainMatrix.fill(0)
      args.defaultProjectionData.fallbackMatrix.fill(0)
    })
  })
  map.jumpTo({ center: [5, 5] })
  await vi.waitFor(() => expect(setView.mock.calls.length).toBeGreaterThan(4), LONG)
  const views = setView.mock.calls.map(([view]) => view)
  const first = views.findIndex(view => view.cameraChanged)
  expect(views.filter(view => view.cameraChanged)).toHaveLength(1)
  expect(views[first]!.projectionData.mainMatrix[0]).not.toBe(0)
  for (const view of views.slice(first)) {
    expect(Array.from(view.projectionData.mainMatrix)).toEqual(
      Array.from(views[first]!.projectionData.mainMatrix)
    )
  }
})

test('the overlay follows the size of the map', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  await waitForOverlay(map)
  const setView = vi.spyOn(layer.visualiser!, 'setView')
  map.getContainer().style.width = '200px'
  map.resize()
  map.redraw()
  const canvas = overlayCanvas(map)
  expect(canvas.width).toBe(200)
  expect(canvas.width).toBe(map.getCanvas().width)
  expect(canvas.height).toBe(map.getCanvas().height)
  expect(setView).toHaveBeenCalled()

  // A new pixel ratio keeps the matrices, but not the scale.
  const { metresPerPixel } = setView.mock.lastCall![0]
  map.setPixelRatio(2)
  map.redraw()
  expect(canvas.width).toBe(400)
  expect(setView.mock.lastCall![0].metresPerPixel).toBeCloseTo(
    metresPerPixel / 2,
    3
  )
})

test('the overlay is hidden outside the zoom range, removed with the layer, and can be added again', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  map.setLayerZoomRange('wind', 1, 4)
  await layer.waitForInitialisation()
  const canvas = overlayCanvas(map)
  await waitForOverlay(map)

  map.jumpTo({ zoom: 6 })
  map.redraw()
  expect(canvas.hidden).toBe(true)
  const hiddenFrames = spyOnFrames(layer)
  await wait(100)
  expect(hiddenFrames).not.toHaveBeenCalled()

  map.jumpTo({ zoom: 2 })
  map.redraw()
  expect(canvas.hidden).toBe(false)
  expect(hiddenFrames).toHaveBeenCalledOnce()

  const draw = vi.mocked(GeographicStreamlineVisualiser.prototype.renderFrame)
  map.removeLayer('wind')
  expect(canvas.isConnected).toBe(false)
  expect(layer.context).toBeNull()
  draw.mockClear()
  await wait(100)
  expect(draw).not.toHaveBeenCalled()

  map.addLayer(layer)
  await layer.waitForInitialisation()
  const canvases = map.getCanvasContainer().querySelectorAll('canvas')
  expect(canvases).toHaveLength(2)
  await waitForOverlay(map)
  const frames = spyOnFrames(layer)
  await vi.waitFor(() => expect(frames.mock.calls.length).toBeGreaterThan(2), LONG)
  expect(layer.context!.getError()).toBe(WebGL2RenderingContext.NO_ERROR)
})

test('the overlay stops with its map, and survives a replaced style', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  await waitForOverlay(map)

  // MapLibre calls onRemove() in neither of these cases.
  const replaced = overlayCanvas(map)
  map.setStyle({ version: 8, sources: {}, layers: [] }, { diff: false })
  await map.once('style.load')
  map.redraw()
  expect(replaced.isConnected).toBe(false)
  map.addLayer(layer)
  await layer.waitForInitialisation()
  const canvases = map.getCanvasContainer().querySelectorAll('canvas')
  expect(canvases).toHaveLength(2)
  await waitForOverlay(map)

  map.remove()
  expect(canvases[1]!.isConnected).toBe(false)
  expect(layer.context).toBeNull()
  expect(layer.visualiser).toBeNull()
  const draw = vi.mocked(GeographicStreamlineVisualiser.prototype.renderFrame)
  draw.mockClear()
  await wait(100)
  expect(draw).not.toHaveBeenCalled()
  layer.onRemove()
})

test('the overlay stops when its style is gone and the map draws no more frames', async () => {
  stubDrawing()
  // A style that never finishes loading.
  const fetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    (input instanceof Request ? input.url : String(input)).includes('pending')
      ? new Promise(() => {})
      : fetch(input, init)
  )
  for (const style of [null, 'https://example.test/pending.json']) {
    const map = await createMap()
    const layer = createLayer('wind', { overlay: true })
    map.addLayer(layer)
    await layer.waitForInitialisation()
    await waitForOverlay(map)
    await settle(map)

    const canvas = overlayCanvas(map)
    const gl = layer.context!
    const { trailTexture } = layer.visualiser as unknown as {
      trailTexture: WebGLTexture
    }
    expect(gl.isTexture(trailTexture)).toBe(true)
    const numListeners = countResizeListeners(map)
    const onRender = vi.fn()
    map.on('render', onRender)
    map.setStyle(style, { diff: false })
    await vi.waitFor(
      () => expect(canvas.isConnected, String(style)).toBe(false),
      { timeout: 2000 }
    )
    expect(onRender).not.toHaveBeenCalled()
    // The layer is removed completely, although nothing called onRemove().
    expect(gl.isTexture(trailTexture)).toBe(false)
    expect(layer.context).toBeNull()
    expect(layer.visualiser).toBeNull()
    expect(countResizeListeners(map)).toBe(numListeners - 1)
    const repaint = vi.spyOn(map, 'triggerRepaint')
    layer.setVelocityField(createField())
    expect(repaint).not.toHaveBeenCalled()

    // Neither a late onRemove() nor adding the layer again is a problem.
    layer.onRemove()
    map.setStyle({ version: 8, sources: {}, layers: [] }, { diff: false })
    await map.once('style.load')
    map.addLayer(layer)
    await layer.waitForInitialisation()
    await waitForOverlay(map)
  }
})

test('the overlay of a removed map does not remove a layer that was added again', async () => {
  stubDrawing()
  const [first, second] = [await createMap(), await createMap()]
  const layer = createLayer('wind', { overlay: true })
  // Runs before the overlay's own listener for the same event.
  first.on('remove', () => second.addLayer(layer))
  first.addLayer(layer)
  await layer.waitForInitialisation()
  first.remove()
  expect(layer.context).not.toBeNull()
  await layer.waitForInitialisation()
  expect(layer.visualiser!.isInitialised).toBe(true)
  await waitForOverlay(second)
})

test('a hidden overlay is removed when its style is gone', async () => {
  stubDrawing()
  for (const hasDrawn of [true, false]) {
    const map = await createMap()
    const layer = createLayer('wind', { overlay: true })
    map.addLayer(layer)
    if (hasDrawn) {
      await layer.waitForInitialisation()
      await waitForOverlay(map)
    }
    map.setLayerZoomRange('wind', 10, 12)
    await layer.waitForInitialisation()
    const canvas = overlayCanvas(map)
    await vi.waitFor(() => expect(canvas.hidden).toBe(true), LONG)
    await settle(map)

    const onRender = vi.fn()
    map.on('render', onRender)
    map.setStyle(null)
    await vi.waitFor(() => expect(canvas.isConnected).toBe(false), {
      timeout: 3000
    })
    expect(layer.context).toBeNull()
    expect(onRender).not.toHaveBeenCalled()
  }
})

test('an overlay layer with a caller-owned texture can be added again', async () => {
  stubDrawing()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  const chunk = createField()
  const createTextureField = () => ({
    grid: chunk.grid,
    texture: chunk.createTexture(layer.context!),
    maxVelocity: 20
  })
  const isRendering = () =>
    (layer.visualiser as unknown as { isRendering: boolean }).isRendering

  map.addLayer(layer)
  await layer.waitForInitialisation()
  const outdated = createTextureField()
  layer.setVelocityField(outdated)
  await waitForOverlay(map)

  // The texture was lost with the context of the overlay.
  map.removeLayer('wind')
  map.addLayer(layer)
  await layer.waitForInitialisation()
  expect(layer.visualiser!.velocityField).toBeNull()
  expect(isRendering()).toBe(true)
  layer.setVelocityField(createTextureField())
  await waitForOverlay(map)

  // An unusable field is reported, but does not block a valid one later.
  map.removeLayer('wind')
  layer.setVelocityField(outdated)
  map.addLayer(layer)
  await expect(layer.waitForInitialisation()).rejects.toThrow('layer.context')
  expect(isRendering()).toBe(true)
  const valid = createTextureField()
  layer.setVelocityField(valid)
  expect(layer.visualiser!.velocityField).toBe(valid)
  await waitForOverlay(map)
})

test('the overlay draws as soon as its shaders are ready, despite a low frame-rate limit', async () => {
  // Skip the GPU work, but not the check that the programs are ready.
  const prototype =
    GeographicStreamlineVisualiser.prototype as unknown as Record<
      'updateSpawnData' | 'renderTrails' | 'renderComposite',
      () => void
    >
  vi.spyOn(prototype, 'updateSpawnData').mockImplementation(() => {})
  vi.spyOn(prototype, 'renderComposite').mockImplementation(() => {})
  const drawn = vi.spyOn(prototype, 'renderTrails').mockImplementation(() => {})
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true, overlayMaxFps: 0.01 })
  map.addLayer(layer)
  await waitForDrawing(map, layer)
  await vi.waitFor(() => expect(drawn).toHaveBeenCalledOnce(), { timeout: 3000 })

  // The same goes for a new field, which does not redraw the map either.
  await settle(map)
  const onRender = vi.fn()
  map.on('render', onRender)
  layer.setVelocityField(createField())
  await vi.waitFor(() => expect(drawn).toHaveBeenCalledTimes(2), { timeout: 3000 })
  await wait(100)
  expect(drawn).toHaveBeenCalledTimes(2)
  expect(onRender).not.toHaveBeenCalled()
})

test('destroying the visualiser while its shaders link releases all resources', async () => {
  const gl = new OffscreenCanvas(SIZE, SIZE).getContext('webgl2')!
  const resources = trackResources(gl)
  const visualiser = new GeographicStreamlineVisualiser(gl, SIZE, SIZE, 16, {
    style: StreamlineStyle.LightParticlesOnMagnitude,
    particleSize: 2,
    speedFactor: 0.1,
    fadeAmountPerSecond: 3,
    maxDisplacement: 1,
    maxAge: 2,
    adaptiveDensity: true
  })
  const initialisation = visualiser.initialise(colormap)
  visualiser.destruct()
  await initialisation
  expect(resources.programs.length).toBeGreaterThan(0)
  expect(visualiser.isInitialised).toBe(false)
  resources.expectDeleted()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('removing the layer before it is initialised leaves nothing behind', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  map.removeLayer('wind')
  await layer.waitForInitialisation().catch(() => {})
  await wait(50)
  expect(map.getCanvasContainer().querySelectorAll('canvas')).toHaveLength(1)
})

test('overlay mode rejects velocity textures of another context', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { overlay: true })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  const chunk = createField()
  const foreign = chunk.createTexture(map.painter.context.gl as WebGL2RenderingContext)
  const own = chunk.createTexture(layer.context!)
  const { grid } = chunk
  expect(() =>
    layer.setVelocityField({ grid, texture: foreign, maxVelocity: 20 })
  ).toThrow('layer.context')
  layer.setVelocityField({ grid, texture: own, maxVelocity: 20 })
  expect(layer.context!.getError()).toBe(WebGL2RenderingContext.NO_ERROR)
})

test('maxFps limits map redraws without the overlay, but not while the camera moves', async () => {
  stubDrawing()
  const map = await createMap()
  const layer = createLayer('wind', { maxFps: 10 })
  map.addLayer(layer)
  await layer.waitForInitialisation()
  // Measure repaint requests on a controlled clock. Other WebGL contexts
  // can stall delivery of MapLibre render events on the shared GPU process.
  const checkRepaint = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const clock = vi.spyOn(document.timeline, 'currentTime', 'get')
      .mockImplementation(() => performance.now())
    const repaint = vi.spyOn(map, 'triggerRepaint')
    try {
      map.redraw()
      repaint.mockClear()
      vi.advanceTimersByTime(90)
      expect(repaint).not.toHaveBeenCalled()
      vi.advanceTimersByTime(10)
      expect(repaint).toHaveBeenCalledOnce()
    } finally {
      repaint.mockRestore()
      clock.mockRestore()
      vi.useRealTimers()
    }
  }
  checkRepaint()

  // Every frame of the map shows the particles for its own camera.
  const setView = vi.spyOn(layer.visualiser!, 'setView')
  for (let step = 1; step <= 5; step++) {
    map.jumpTo({ center: [step, step] })
    map.redraw()
    expect(setView).toHaveBeenCalledTimes(step)
    expect(setView.mock.lastCall![0].cameraChanged).toBe(true)
  }

  // A pending repaint is cancelled with the layer, which can be added again.
  layer.onRemove()
  const { repaintTimer } = layer as unknown as { repaintTimer: unknown }
  expect(repaintTimer).toBeUndefined()
  layer.onAdd(map, map.painter.context.gl as WebGL2RenderingContext)
  await layer.waitForInitialisation()
  checkRepaint()
  const onRender = vi.fn()
  map.on('render', onRender)
  map.removeLayer('wind')
  await map.once('idle')
  onRender.mockClear()
  await wait(250)
  expect(onRender).not.toHaveBeenCalled()
})

test('maxFps keeps the average rate if it does not divide the refresh rate', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const refresh = 1000 / 60
  let now = 0
  vi.spyOn(document.timeline, 'currentTime', 'get').mockImplementation(
    () => now
  )
  for (const [maxFps, expected] of [
    [10, 10],
    [24, 24],
    [30, 30],
    [45, 45],
    [60, 60],
    [1000, 60]
  ] as const) {
    const layer = createLayer('wind', { maxFps })
    let isRequested = true
    const internals = layer as unknown as {
      map: { triggerRepaint(): void }
      scheduleRepaint(): void
    }
    internals.map = {
      triggerRepaint: () => {
        isRequested = true
      }
    }
    let frames = 0
    now = performance.now()
    for (let i = 0; i < 600; i++) {
      if (isRequested) {
        isRequested = false
        frames++
        internals.scheduleRepaint()
      }
      vi.advanceTimersByTime(refresh)
      now += refresh
    }
    expect(Math.abs(frames / 10 - expected), `${maxFps} fps`).toBeLessThan(0.5)
    vi.clearAllTimers()
  }
})

/** The spawn table for a view of the whole Mercator world. */
function worldSpawnTable(size = 16) {
  const data = new Float32Array(4 * size * size)
  for (let i = 0; i < size * size; i++) {
    const lon = (((i % size) + 0.5) / size - 0.5) * 2 * Math.PI
    const y = (Math.floor(i / size) + 0.5) / size
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y)))
    data.set(
      [
        Math.cos(lat) * Math.cos(lon),
        Math.cos(lat) * Math.sin(lon),
        Math.sin(lat),
        1
      ],
      4 * i
    )
  }
  return { width: size, height: size, data }
}

test('a transparent canvas stores premultiplied colour with source-over alpha', async () => {
  const canvas = new OffscreenCanvas(SIZE, SIZE)
  const gl = canvas.getContext('webgl2', { antialias: false })!
  const visualiser = new GeographicStreamlineVisualiser(
    gl,
    SIZE,
    SIZE,
    256,
    {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 8,
      speedFactor: 0.1,
      fadeAmountPerSecond: 0,
      maxDisplacement: 1,
      maxAge: 2,
      particleColor: '#ff0000',
      particleOverlayOpacity: 0.5
    },
    undefined,
    true
  )
  onTestFinished(() => visualiser.destruct())
  await visualiser.initialise(colormap)
  const matrix = [2, 0, 0, 0, 0, -2, 0, 0, 0, 0, 1, 0, -1, 1, 0, 1]
  const shaderData = {
    variantName: 'mercator',
    vertexShaderPrelude: `const float PI = 3.141592653589793;
uniform mat4 u_projection_matrix;
vec4 projectTile(vec2 p) {return u_projection_matrix*vec4(p,0.0,1.0);}
vec4 projectTile(vec2 p,vec2 rawPos) {return projectTile(p);}`,
    define: '#define PROJECTION_MERCATOR'
  }
  await visualiser.prepare(shaderData)
  visualiser.setVelocityField(createField(), true)
  visualiser.start()
  const spawnTable = worldSpawnTable()
  const blend = vi.spyOn(gl, 'blendFuncSeparate')
  const plainBlend = vi.spyOn(gl, 'blendFunc')

  const spriteUrl = await createSpriteUrl()
  for (const isSprite of [false, true]) {
    for (const style of [
      StreamlineStyle.LightParticlesOnMagnitude,
      StreamlineStyle.DarkParticlesOnMagnitude,
      StreamlineStyle.MagnitudeColoredParticles,
      StreamlineStyle.ColoredParticles,
      StreamlineStyle.ParticlesOnly
    ]) {
      await visualiser.updateOptions({
        style,
        spriteUrl: isSprite ? spriteUrl : undefined
      })
      // A moving camera draws the composite directly, a static one from the
      // cache.
      for (const cameraChanged of [true, false]) {
        const label = `style ${style}, sprite ${isSprite}, moving ${cameraChanged}`
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
        blend.mockClear()
        plainBlend.mockClear()
        visualiser.setView({
          shaderData,
          projectionData: {
            mainMatrix: matrix,
            fallbackMatrix: matrix,
            tileMercatorCoords: [0, 0, 1, 1],
            clippingPlane: [0, 0, 0, 0],
            projectionTransition: 0
          },
          metresPerPixel: 150_000,
          spawnTable,
          worldCopies: [0, 0],
          cameraChanged
        })
        visualiser.renderFrame(1 / 60)
        // One composite, and one draw of the sprites on top of it.
        expect(blend, label).toHaveBeenCalledTimes(isSprite ? 2 : 1)
        expect(plainBlend, label).not.toHaveBeenCalledWith(
          gl.SRC_ALPHA,
          gl.ONE_MINUS_SRC_ALPHA
        )
        const pixels = readPixels(gl)
        let maxAlpha = 0
        let excess = 0
        let deficit = 0
        for (let i = 0; i < pixels.length; i += 4) {
          const alpha = pixels[i + 3]!
          const colour = Math.max(pixels[i]!, pixels[i + 1]!, pixels[i + 2]!)
          maxAlpha = Math.max(maxAlpha, alpha)
          excess = Math.max(excess, colour - alpha)
          deficit = Math.max(deficit, alpha - colour)
        }
        expect(maxAlpha, label).toBeGreaterThan(100)
        // Premultiplied colour never exceeds alpha, and equals it for colours
        // with a full channel, such as the red field and white trails.
        expect(excess, label).toBeLessThanOrEqual(1)
        if (
          !isSprite &&
          style !== StreamlineStyle.DarkParticlesOnMagnitude &&
          style !== StreamlineStyle.ColoredParticles
        ) {
          expect(deficit, label).toBeLessThanOrEqual(1)
        }
      }
    }
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
})
