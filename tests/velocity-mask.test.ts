import { expect, onTestFinished, test, vi } from 'vite-plus/test'
import { VelocityImage } from '@/utils/velocity-image'
import { createWebGl2Context, readTexture } from './utils'
import { trackResources } from './utils/resources'
import { createVelocityImage } from './utils/velocity'
import { createVisualiser } from './utils/visualiser'

/** Every R and G byte, with G varying per row, at the given alphas. */
function exhaustiveImage(channels: 3 | 4, alphas: number[]): VelocityImage {
  const height = 256 * alphas.length
  const data = new Uint8Array(256 * height * channels)
  for (let i = 0; i < 256 * height; i++) {
    const row = Math.floor(i / 256)
    data[channels * i] = i % 256
    data[channels * i + 1] = row % 256
    data[channels * i + 2] = (i * 7) % 256
    if (channels === 4) data[channels * i + 3] = alphas[Math.floor(row / 256)]!
  }
  return new VelocityImage(data, 256, height, 0, 0, 1, 1)
}

function bytes(image: VelocityImage): Uint8Array {
  return (image as unknown as { data: Uint8Array }).data
}

/** The planar shaders read only R, G and alpha. */
function withoutBlue(pixels: Uint8Array): Uint8Array {
  return pixels.map((value, i) => (i % 4 === 2 ? 0 : value))
}

test.each([
  [3, [255], false],
  [4, [0, 1, 127, 128, 254, 255], false],
  [4, [0, 1, 127, 128, 254, 255], true]
] as const)(
  'the GPU mask equals the CPU mask for %i channels, alphas %j, premultiply and flip %s',
  async (channels, alphas, premultiply) => {
    const gl = createWebGl2Context()
    const image = exhaustiveImage(channels, [...alphas])
    const { width, height } = image
    const original = bytes(image).slice()
    const reference = image.toPlanarTexture(gl)
    const expected = withoutBlue(readTexture(gl, reference, width, height))
    gl.deleteTexture(reference)

    const { visualiser, internals } = await createVisualiser(gl)
    // MapLibre leaves this on after uploading its own images.
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, premultiply)
    visualiser.setVelocityImage(image, false)
    const actual = readTexture(gl, internals.velocityTexture, width, height)

    // Compare as buffers: a deep comparison of millions of bytes is slow.
    expect(withoutBlue(actual).findIndex((v, i) => v !== expected[i])).toBe(-1)
    expect(bytes(image).findIndex((v, i) => v !== original[i])).toBe(-1)
    expect(gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL)).toBe(premultiply)
    expect(gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL)).toBe(premultiply)
    gl.bindTexture(gl.TEXTURE_2D, internals.velocityTexture)
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) {
      expect(gl.getTexParameter(gl.TEXTURE_2D, filter)).toBe(gl.LINEAR)
    }
    expect(gl.getError()).toBe(gl.NO_ERROR)
  }
)

test('time steps of equal size allocate no GPU resources', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const texture = internals.velocityTexture
  const resources = trackResources(gl)
  const storage = vi.spyOn(gl, 'texStorage2D')

  visualiser.setVelocityImage(createVelocityImage(16, 16), false)

  expect(internals.velocityTexture).toBe(texture)
  expect(storage).not.toHaveBeenCalled()
  expect(resources.textures).toHaveLength(0)
  expect(resources.framebuffers).toHaveLength(0)
})

test('the mask pass works in and restores arbitrary WebGL state', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const [draw, read] = [gl.createFramebuffer(), gl.createFramebuffer()]
  const vertexArray = gl.createVertexArray()
  const capabilities = [
    gl.BLEND,
    gl.SCISSOR_TEST,
    gl.CULL_FACE,
    gl.DEPTH_TEST,
    gl.STENCIL_TEST,
    gl.RASTERIZER_DISCARD
  ]
  onTestFinished(() => {
    capabilities.forEach(capability => gl.disable(capability))
    gl.colorMask(true, true, true, true)
  })

  // Every setting below would spoil the pass if it were left on.
  capabilities.forEach(capability => gl.enable(capability))
  gl.blendFunc(gl.ZERO, gl.ONE)
  gl.scissor(1, 1, 2, 2)
  gl.cullFace(gl.FRONT_AND_BACK)
  gl.depthFunc(gl.NEVER)
  gl.stencilFunc(gl.NEVER, 0, 0xff)
  gl.colorMask(false, true, false, false)
  gl.viewport(3, 4, 5, 6)
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw)
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read)
  gl.bindVertexArray(vertexArray)
  gl.activeTexture(gl.TEXTURE5)
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
  const names = [
    gl.DRAW_FRAMEBUFFER_BINDING,
    gl.READ_FRAMEBUFFER_BINDING,
    gl.VERTEX_ARRAY_BINDING,
    gl.CURRENT_PROGRAM,
    gl.ACTIVE_TEXTURE,
    gl.TEXTURE_BINDING_2D,
    gl.VIEWPORT,
    gl.SCISSOR_BOX,
    gl.COLOR_WRITEMASK,
    gl.BLEND_SRC_RGB,
    gl.BLEND_DST_RGB
  ]
  const state = () => [
    ...names.map(name => gl.getParameter(name)),
    ...capabilities.map(capability => gl.isEnabled(capability))
  ]
  const before = state()

  // Once with new textures and once reusing them.
  for (const value of [10, 20]) {
    const data = new Uint8Array(8 * 4 * 4).fill(value)
    visualiser.setVelocityImage(new VelocityImage(data, 8, 4, 0, 0, 1, 1), false)
    const after = state()
    before.forEach((expected, i) => {
      if (typeof expected === 'object' && expected && 'length' in expected) {
        expect(after[i]).toEqual(expected)
      } else {
        // Compare WebGL objects by identity; they all look equal otherwise.
        expect(Object.is(after[i], expected)).toBe(true)
      }
    })

    gl.disable(gl.SCISSOR_TEST)
    const pixels = readTexture(gl, internals.velocityTexture, 8, 4)
    expect(pixels).toEqual(
      new Uint8Array(Array(32).fill([value, value, value, 255]).flat())
    )
    gl.enable(gl.SCISSOR_TEST)
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw)
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read)
  }
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('switching to a caller-owned texture and teardown free all mask resources', async () => {
  const gl = createWebGl2Context()
  const image = createVelocityImage(16, 16)
  const external = image.toPlanarTexture(gl)
  const contents = readTexture(gl, external, 16, 16)
  const { visualiser } = await createVisualiser(gl, { velocityImage: null, autoCleanup: false })
  const resources = trackResources(gl)

  visualiser.setVelocityImage(image, false)
  expect(resources.textures).toHaveLength(2)
  expect(resources.framebuffers).toHaveLength(1)
  visualiser.setVelocityTexture(external, image, false)
  resources.expectDeleted()

  visualiser.setVelocityImage(image, false)
  visualiser.setVelocityImage(createVelocityImage(8, 8), false)
  visualiser.destruct()
  resources.expectDeleted()
  expect(readTexture(gl, external, 16, 16)).toEqual(contents)
  gl.deleteTexture(external)
  expect(gl.getError()).toBe(gl.NO_ERROR)
})

test('an unsupported image leaves the current velocity in place', async () => {
  const gl = createWebGl2Context()
  const { visualiser, internals } = await createVisualiser(gl)
  const texture = internals.velocityTexture
  const contents = readTexture(gl, texture, 16, 16)
  const invalid = new VelocityImage(new Uint8Array(5), 16, 16, 0, 0, 1, 1)

  expect(() => visualiser.setVelocityImage(invalid, false)).toThrow(/RGB/)
  expect(internals.velocityTexture).toBe(texture)
  expect(readTexture(gl, texture, 16, 16)).toEqual(contents)
})

test('ignores a velocity image that arrives after destruction', async () => {
  const gl = createWebGl2Context()
  const { visualiser } = await createVisualiser(gl)
  visualiser.destruct()
  const resources = trackResources(gl)
  visualiser.setVelocityImage(createVelocityImage(16, 16), false)
  expect(resources.textures).toHaveLength(0)
  expect(gl.getParameter(gl.FRAMEBUFFER_BINDING)).toBeNull()
  expect(gl.getError()).toBe(gl.NO_ERROR)
})
