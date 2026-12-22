import type { Map } from 'maplibre-gl'

const ORPHAN_CHECK_INTERVAL_MS = 1000

/** A separate canvas above the map, below DOM markers and controls. */
export class AnimationOverlay {
  readonly gl: WebGL2RenderingContext
  private readonly canvas = document.createElement('canvas')
  private frame?: number
  private visibleThisFrame = false
  private drawWithMap = false
  private skipNextTick = false
  private lastDraw?: number
  private isDestroyed = false
  private readonly style: Map['style']
  private readonly orphanCheck: ReturnType<typeof setInterval>

  /**
   * @param removeOwner removes the owning layer completely, including this overlay.
   *   Called when the layer's map or style is gone, since MapLibre does not
   *   call onRemove() of its custom layers then.
   */
  constructor(
    private readonly map: Map,
    private readonly draw: () => void,
    private readonly removeOwner: () => void,
    private readonly maxFps?: number
  ) {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false
    })
    if (!gl) throw new Error('WebGL2 is required for the overlay.')
    this.gl = gl
    this.style = map.style
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    this.canvas.hidden = true
    this.resize()
    map.getCanvas().after(this.canvas)
    map.on('render', this.syncVisibility)
    map.on('remove', this.remove)
    // MapLibre has no event for setStyle(null), and a hidden overlay has no
    // animation loop that would notice.
    this.orphanCheck = setInterval(() => {
      if (this.isOrphaned) this.remove()
    }, ORPHAN_CHECK_INTERVAL_MS)
  }

  /** Whether the overlay is shown and draws its own frames. */
  get isAnimating(): boolean {
    return this.frame !== undefined
  }

  /** Matches the map canvas; returns whether the size changed. */
  resize(): boolean {
    const { width, height } = this.map.getCanvas()
    const { canvas } = this
    if (canvas.width === width && canvas.height === height) return false
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    return true
  }

  /**
   * Keeps the overlay visible after the current map frame. MapLibre skips the
   * custom layer callback outside its zoom/visibility range.
   *
   * @param drawWithMap draw as part of this map frame, regardless of the
   *   frame-rate limit, so that the overlay does not lag behind the map.
   */
  markVisible(drawWithMap = false): void {
    this.visibleThisFrame = true
    this.drawWithMap = drawWithMap
  }

  /** Draws in the next frame, regardless of the frame-rate limit. */
  requestDraw(): void {
    this.lastDraw = undefined
  }

  /**
   * Whether the style that the layer was added to is gone. MapLibre replaces or
   * deletes a style without calling onRemove() of its custom layers, and does
   * not necessarily draw another frame.
   */
  private get isOrphaned(): boolean {
    return this.map.style !== this.style
  }

  // An event that is already being dispatched still reaches a destroyed
  // overlay, whose owner may have been added again in the meantime.
  private readonly remove = () => {
    if (!this.isDestroyed) this.removeOwner()
  }

  private readonly syncVisibility = () => {
    if (this.isOrphaned) {
      this.remove()
      return
    }
    if (!this.visibleThisFrame) {
      this.hide()
      return
    }
    this.visibleThisFrame = false
    if (this.frame === undefined) {
      this.canvas.hidden = false
      this.frame = requestAnimationFrame(this.tick)
    }
    if (this.drawWithMap) {
      this.drawWithMap = false
      // While the camera moves, the map draws in the next frame as well; do
      // not also draw the outdated camera there.
      this.skipNextTick = true
      this.drawFrame(performance.now())
    }
  }

  private readonly tick = (now: number) => {
    if (this.isOrphaned) {
      this.remove()
      return
    }
    const interval = this.maxFps ? 1000 / this.maxFps : 0
    if (this.skipNextTick) {
      this.skipNextTick = false
    } else if (
      this.lastDraw === undefined ||
      now - this.lastDraw >= interval - 0.1
    ) {
      this.drawFrame(now)
    }
    this.frame = requestAnimationFrame(this.tick)
  }

  private drawFrame(now: number): void {
    this.lastDraw = now
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    this.draw()
  }

  hide(): void {
    this.visibleThisFrame = false
    this.drawWithMap = false
    this.skipNextTick = false
    this.canvas.hidden = true
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.frame = undefined
    this.lastDraw = undefined
  }

  destruct(): void {
    this.isDestroyed = true
    this.hide()
    this.map.off('render', this.syncVisibility)
    this.map.off('remove', this.remove)
    clearInterval(this.orphanCheck)
    this.canvas.remove()
  }
}
