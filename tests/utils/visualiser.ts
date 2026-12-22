import { onTestFinished } from 'vite-plus/test'
import { StreamlineStyle } from '@/render'
import type { ParticleRenderer } from '@/render/particles'
import type { ParticlePropagator } from '@/render/propagator'
import { Colormap } from '@/utils/colormap'
import { VelocityImage } from '@/utils/velocity-image'
import { StreamlineVisualiser } from '@/visualiser'
import { createVelocityImage } from './velocity'

export interface VisualiserInternals {
  dtMin: number
  trail: { width: number; height: number }
  trailTexture: WebGLTexture
  velocityTexture: WebGLTexture

  fadeRenderer: {
    framebuffer: WebGLFramebuffer
    render(fadeAmount: number): void
  }

  particlePropagator: Omit<ParticlePropagator, 'velocityTexture'> & {
    velocityTexture: WebGLTexture
  }

  particleRenderer: ParticleRenderer

  finalRenderer: {
    velocityTexture: WebGLTexture
    colormapTexture: WebGLTexture
  }

  perimeterTree: {
    updateRow(row: number, fn: () => void): void
  }
}

type VisualiserOptions = NonNullable<
  ConstructorParameters<typeof StreamlineVisualiser>[4]
>

export interface CreateVisualiserOptions {
  width?: number
  height?: number
  numParticles?: number
  options?: Partial<VisualiserOptions>
  colormap?: Colormap
  velocityImage?: VelocityImage | null
  resetParticles?: boolean
  autoCleanup?: boolean
}

const DEFAULT_OPTIONS: VisualiserOptions = {
  style: StreamlineStyle.LightParticlesOnMagnitude,
  particleSize: 2,
  speedFactor: 0.1,
  fadeAmountPerSecond: 1,
  maxDisplacement: 1,
  maxAge: 2
}

export function createColormap(): Colormap {
  return new Colormap(
    [0, 1],
    [
      { r: 0, g: 0, b: 0 },
      { r: 255, g: 255, b: 255 }
    ]
  )
}

export async function createVisualiser(
  gl: WebGL2RenderingContext,
  {
    width = 16,
    height = 16,
    numParticles = 64,
    options = {},
    colormap = createColormap(),
    velocityImage = createVelocityImage(width, height),
    resetParticles = true,
    autoCleanup = true
  }: CreateVisualiserOptions = {}
): Promise<{
  visualiser: StreamlineVisualiser
  internals: VisualiserInternals
}> {
  const visualiser = new StreamlineVisualiser(
    gl,
    width,
    height,
    numParticles,
    {
      ...DEFAULT_OPTIONS,
      ...options
    }
  )

  if (autoCleanup) {
    onTestFinished(() => {
      visualiser.destruct()
    })
  }

  await visualiser.initialise(colormap)

  if (velocityImage) {
    visualiser.setVelocityImage(velocityImage, resetParticles)
  }

  return {
    visualiser,
    internals: visualiser as unknown as VisualiserInternals
  }
}