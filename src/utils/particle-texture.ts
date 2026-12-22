import { createTexture } from './textures'

export enum TrailParticleShape {
  Circle = 'circle',
  Rectangle = 'rectangle'
}

export interface TrailParticleOptions {
  shape: TrailParticleShape
  aspectRatio?: number
  doRotate?: boolean
}

/** The options that determine how particles look. */
export interface ParticleAppearanceOptions {
  particleSize: number
  particleColor?: string
  spriteUrl?: URL
  trailParticleOptions?: TrailParticleOptions
}

// Snapshot primitive values because callers can mutate nested options in place.
export function particleTextureKey(options: ParticleAppearanceOptions): string {
  const shape = options.trailParticleOptions?.shape ?? TrailParticleShape.Circle
  const aspect = options.trailParticleOptions?.aspectRatio ?? 1
  return [particleTextureSize(options), shape, aspect, options.particleColor ?? 'black'].join(':')
}

export class SpriteTextureLoader {
  private key?: string | null
  private pending?: Promise<void>

  update(
    gl: WebGL2RenderingContext,
    options: ParticleAppearanceOptions,
    apply: (texture: WebGLTexture | null) => void
  ): Promise<void> | undefined {
    const key = options.spriteUrl
      ? particleTextureSize(options) + ':' + options.spriteUrl.href
      : undefined
    if (key === this.key) return this.pending
    this.key = key
    if (!key) {
      this.pending = undefined
      apply(null)
      return
    }

    const pending = createSpriteTexture(gl, options)
      .then(texture => {
        if (this.pending === pending) apply(texture)
        else gl.deleteTexture(texture)
      })
      .catch(error => {
        if (this.pending === pending) this.key = null
        throw error
      })
      .finally(() => {
        if (this.pending === pending) this.pending = undefined
      })
    this.pending = pending
    return pending
  }

  cancel(): void {
    this.pending = undefined
    this.key = undefined
  }
}

export function determineDoRotateParticles(
  options: Partial<ParticleAppearanceOptions>
): boolean {
  const configuredDoRotate = options.trailParticleOptions?.doRotate
  if (configuredDoRotate !== undefined) {
    return configuredDoRotate
  }
  const shape = options.trailParticleOptions?.shape ?? TrailParticleShape.Circle
  return shape !== TrailParticleShape.Circle
}

/**
 * Returns whether to draw trails as segments between successive positions.
 *
 * Circles look the same from every direction, and rectangles that rotate are
 * aligned with their segment. Other rectangles have to be stamped, because the
 * area they sweep depends on the direction in which they move.
 */
export function determineDoDrawSegments(
  options: Partial<ParticleAppearanceOptions>
): boolean {
  const shape = options.trailParticleOptions?.shape ?? TrailParticleShape.Circle
  return shape === TrailParticleShape.Circle || determineDoRotateParticles(options)
}

// Longest trail segment in CSS pixels, for accuracy in curved flow.
const MAX_SEGMENT_LENGTH = 8

/**
 * Returns the maximum distance in drawing buffer pixels that a particle moves
 * in one propagation step.
 */
export function maxStepPixels(
  options: ParticleAppearanceOptions & { maxDisplacement: number }
): number {
  const { maxDisplacement } = options
  const maxStep = determineDoDrawSegments(options)
    ? Math.max(maxDisplacement, Math.min(1, maxDisplacement) * MAX_SEGMENT_LENGTH)
    : maxDisplacement
  return maxStep * (globalThis.devicePixelRatio ?? 1)
}

/**
 * Returns the size of particle textures in pixels.
 *
 * The final particle size in pixels depends on the display scaling, so this
 * takes it into account.
 */
export function particleTextureSize(options: ParticleAppearanceOptions): number {
  const scalingFactor = globalThis.devicePixelRatio ?? 1
  return Math.ceil(2 * scalingFactor * options.particleSize)
}

/** Converts a CSS colour to RGBA components in 0..1. */
export function parseCssRgbaColor(
  color: string
): [number, number, number, number] {
  const canvas = new OffscreenCanvas(1, 1)
  const context = canvas.getContext('2d')
  if (context === null) {
    throw new Error('Could not initialise 2D offscreen canvas.')
  }
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data
  return [(r ?? 0) / 255, (g ?? 0) / 255, (b ?? 0) / 255, (a ?? 255) / 255]
}

/** Converts a CSS colour to RGB components in 0..1. */
export function parseCssColor(color: string): [number, number, number] {
  const [r, g, b] = parseCssRgbaColor(color)
  return [r, g, b]
}

/** Draws the trail particle shape into a new texture. */
export function createParticleTexture(
  gl: WebGL2RenderingContext,
  options: ParticleAppearanceOptions
): WebGLTexture {
  const size = particleTextureSize(options)
  const canvas = new OffscreenCanvas(size, size)
  const context = canvas.getContext('2d')
  if (context === null) {
    throw new Error('Could not initialise 2D offscreen canvas.')
  }

  const shape = options.trailParticleOptions?.shape ?? TrailParticleShape.Circle
  const aspectRatio = options.trailParticleOptions?.aspectRatio ?? 1
  const particleColor = options.particleColor ?? 'black'
  if (shape === TrailParticleShape.Circle) {
    if (aspectRatio !== 1) {
      console.warn(
        'Specifying an aspect ratio is not supported circle-shaped trail particles.'
      )
    }

    const radius = 0.5 * size
    context.beginPath()
    context.arc(radius, radius, radius, 0, 2 * Math.PI, false)
    context.fillStyle = particleColor
    context.fill()
  } else {
    const relativeWidth = aspectRatio >= 1 ? 1 : aspectRatio //NOSONAR(S7766) - Keep similarity to line below
    const relativeHeight = aspectRatio <= 1 ? 1 : 1 / aspectRatio
    const width = relativeWidth * size
    const height = relativeHeight * size

    // Put the particle in the centre of the texture.
    const x = 0.5 * (size - width)
    const y = 0.5 * (size - height)

    context.fillStyle = particleColor
    context.fillRect(x, y, width, height)
  }

  const data = context.getImageData(0, 0, size, size).data
  return createTexture(gl, gl.LINEAR, data, size, size)
}

async function loadSprite(url: URL): Promise<HTMLImageElement | Blob> {
  // Keep the browser's image decoder for SVG sprites on the main thread.
  if (typeof Image !== 'undefined') {
    const sprite = new Image()
    sprite.src = url.href
    await sprite.decode()
    return sprite
  }

  // Worker formats depend on createImageBitmap's Blob support. Use a raster
  // sprite (e.g. PNG) in browsers that cannot decode SVG blobs.
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch sprite (HTTP ${response.status}).`)
  }
  return response.blob()
}

/** Loads the sprite image into a new texture. */
export async function createSpriteTexture(
  gl: WebGL2RenderingContext,
  options: ParticleAppearanceOptions
): Promise<WebGLTexture> {
  if (!options.spriteUrl) {
    throw new Error(
      'Cannot create sprite texture if no sprite URL has been specified.'
    )
  }

  const size = particleTextureSize(options)
  const sprite = await loadSprite(options.spriteUrl)

  // Note: sprite images will always be squeezed into a square.
  const bitmap = await createImageBitmap(sprite, {
    resizeWidth: size,
    resizeHeight: size,
    resizeQuality: 'high'
  })

  try {
    return createTexture(gl, gl.LINEAR, bitmap, size, size)
  } finally {
    bitmap.close()
  }
}
