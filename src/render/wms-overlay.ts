import type { Map } from 'maplibre-gl'

/** A separate canvas above the map, below DOM markers and controls. */
export class WMSOverlay {
  readonly gl: WebGL2RenderingContext
  private readonly canvas = document.createElement('canvas')
  private frame?: number
  private visibleThisFrame = false
  private lastDraw?: number

  constructor(
    private readonly map: Map,
    private readonly draw: () => void,
    private readonly maxFps?: number
  ) {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false
    })
    if (!gl) throw new Error('WebGL2 is required for the WMS overlay.')
    this.gl = gl
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    this.canvas.hidden = true
    this.resize()
    map.getCanvas().after(this.canvas)
    map.on('render', this.syncVisibility)
  }

  resize(): void {
    const source = this.map.getCanvas()
    if (this.canvas.width !== source.width) this.canvas.width = source.width
    if (this.canvas.height !== source.height) this.canvas.height = source.height
  }

  // MapLibre skips the custom layer callback outside its zoom/visibility range.
  markVisible(): void {
    this.visibleThisFrame = true
  }

  private readonly syncVisibility = () => {
    if (!this.visibleThisFrame) this.hide()
    else if (this.frame === undefined) {
      this.canvas.hidden = false
      this.frame = requestAnimationFrame(this.tick)
    }
    this.visibleThisFrame = false
  }

  private readonly tick = (now: number) => {
    const interval = this.maxFps ? 1000 / this.maxFps : 0
    if (this.lastDraw === undefined || now - this.lastDraw >= interval - 0.1) {
      this.lastDraw = now
      const gl = this.gl
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      this.draw()
    }
    this.frame = requestAnimationFrame(this.tick)
  }

  hide(): void {
    this.visibleThisFrame = false
    this.canvas.hidden = true
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.lastDraw = undefined
  }

  destruct(): void {
    this.hide()
    this.map.off('render', this.syncVisibility)
    this.canvas.remove()
  }
}
