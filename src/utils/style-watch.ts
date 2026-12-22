import type { Map } from 'maplibre-gl'

const CHECK_INTERVAL_MS = 1000

/**
 * Removes a custom layer when its map or style is gone: MapLibre replaces or
 * deletes a style as a whole without calling onRemove() of its custom layers.
 */
export class StyleWatch {
  private isStopped = false
  private readonly style: Map['style']
  private readonly timer: ReturnType<typeof setInterval>

  /**
   * @param map the map, whose current style must be the style of the layer.
   * @param removeLayer removes the layer completely, and stops this watch.
   */
  constructor(
    private readonly map: Map,
    private readonly removeLayer: () => void
  ) {
    this.style = map.style
    map.on('styledataloading', this.check)
    map.on('remove', this.remove)
    // MapLibre has no event for setStyle(null), and draws no more frames then.
    this.timer = setInterval(this.check, CHECK_INTERVAL_MS)
  }

  /** Removes the layer if its style is gone; returns whether that is so. */
  readonly check = (): boolean => {
    if (this.map.style === this.style) return false
    this.remove()
    return true
  }

  // An event that is already being dispatched still reaches a stopped watch,
  // whose layer may have been added again in the meantime.
  private readonly remove = (): void => {
    if (!this.isStopped) this.removeLayer()
  }

  stop(): void {
    this.isStopped = true
    this.map.off('styledataloading', this.check)
    this.map.off('remove', this.remove)
    clearInterval(this.timer)
  }
}
