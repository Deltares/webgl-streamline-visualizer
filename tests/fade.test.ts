import { afterEach, expect, test, vi } from 'vite-plus/test'
import { trailSize, validateTrailScale } from '@/render/fade'
import { TrailParticleShape } from '@/utils/particle-texture'

afterEach(() => vi.unstubAllGlobals())

function autoWidth(
  dpr: number,
  particleSize: number,
  aspectRatio?: number,
  shape = TrailParticleShape.Rectangle
) {
  vi.stubGlobal('devicePixelRatio', dpr)
  return trailSize(1200, 600, {
    particleSize,
    trailParticleOptions:
      aspectRatio === undefined ? undefined : { shape, aspectRatio },
    trailResolutionScale: 'auto'
  }).width
}

test.each([
  // Particles of normal size: one texel per CSS pixel.
  { dpr: 1, particleSize: 4, width: 1200 },
  { dpr: 2, particleSize: 4, width: 600 },
  { dpr: 3, particleSize: 24, width: 400 },
  { dpr: 1.5, particleSize: 8, width: 800 },
  // Never above the device resolution.
  { dpr: 0.5, particleSize: 4, width: 1200 },
  { dpr: 1, particleSize: 1, width: 1200 },
  { dpr: 2, particleSize: 0, width: 1200 },
  // Small particles stay two texels wide where the device allows it.
  { dpr: 2, particleSize: 3, width: 800 },
  { dpr: 2, particleSize: 2, width: 1200 },
  { dpr: 4, particleSize: 2, width: 600 }
])('automatic trail width is $width of 1200 for $particleSize px at DPR $dpr', ({ dpr, particleSize, width }) => {
  expect(autoWidth(dpr, particleSize)).toBe(width)
})

test('automatic trail size rounds fractional dimensions to the nearest texel', () => {
  vi.stubGlobal('devicePixelRatio', 2)
  expect(trailSize(64, 65, { particleSize: 3, trailResolutionScale: 'auto' }))
    .toEqual({ width: 43, height: 43 })
})

test('the automatic scale uses the short side of rectangular particles', () => {
  expect(autoWidth(2, 8, 1)).toBe(600)
  expect(autoWidth(2, 8, 4)).toBe(1200)
  expect(autoWidth(2, 8, 0.25)).toBe(1200)
  // Circles ignore the aspect ratio.
  expect(autoWidth(2, 8, 4, TrailParticleShape.Circle)).toBe(600)
})

test('the default scale is 1 and validation accepts auto', () => {
  vi.stubGlobal('devicePixelRatio', 2)
  expect(trailSize(1200, 600, { particleSize: 4 })).toEqual({
    width: 1200,
    height: 600
  })
  expect(() => validateTrailScale('auto')).not.toThrow()
  expect(() => validateTrailScale('half' as 'auto')).toThrow(RangeError)
})
