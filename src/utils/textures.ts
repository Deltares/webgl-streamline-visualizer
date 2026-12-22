/**
 * Creates a new texture.
 *
 * This requires that the data are unsigned 8-bit integers for each channel. Based on the size of
 * the data, we determine whether they are RGB or RGBA; other formats are not supported and will
 * raise an error. If no data are specified, uninitialised RGBA storage is allocated, e.g. to be
 * cleared or rendered into through a framebuffer.
 *
 * Values are clamped to the edges at both S- and T-boundaries, and interpolation for minification
 * and magnification is done linearly.
 *
 * @param uniform uniform to bind the texture to.
 * @param data data to assign to the texture, must be unsigned 8-bit integers, or null to only
 *   allocate storage.
 * @param width width of the texture.
 * @param height height of the texture.
 * @returns initialised and bound texture.
 */
export function createTexture(
  gl: WebGL2RenderingContext,
  filter: number,
  data: Uint8Array | Uint8ClampedArray | ImageBitmap | null,
  width: number,
  height: number
): WebGLTexture {
  if (data && ArrayBuffer.isView(data)) {
    return uploadTexture(gl, filter, data, width, height)
  }
  const texture = allocateTexture(gl, filter)
  if (data === null) {
    // Only allocate storage, without uploading any data.
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
  } else {
    // Our data are specified as an ImageBitmap.
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0, // level
      0, // x-offset
      0, // y-offset
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      data
    )
  }

  gl.bindTexture(gl.TEXTURE_2D, null)

  return texture
}

function allocateTexture(gl: WebGL2RenderingContext, filter: number): WebGLTexture {
  const texture = gl.createTexture()
  if (texture === null) {
    throw new Error('Failed to create texture.')
  }

  // Set texture properties and initialise data.
  gl.bindTexture(gl.TEXTURE_2D, texture)

  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)

  return texture
}

type TextureData = Uint8Array | Uint8ClampedArray | Float32Array

function textureFormat(gl: WebGL2RenderingContext, data: TextureData, pixels: number) {
  if (data instanceof Float32Array) return { storage: gl.RG32F, format: gl.RG, type: gl.FLOAT }
  if (data.length === 3 * pixels) return { storage: gl.RGB8, format: gl.RGB, type: gl.UNSIGNED_BYTE }
  if (data.length === 4 * pixels) return { storage: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE }
  throw new Error('Only RGB or RGBA textures are supported.')
}

// Track only storage allocated here. External field textures are never passed in.
interface TextureLayout {
  gl: WebGL2RenderingContext
  width: number
  height: number
  storage: number
  filter: number
}

const layouts = new WeakMap<WebGLTexture, TextureLayout>()

export function uploadTexture(
  gl: WebGL2RenderingContext,
  filter: number,
  data: TextureData,
  width: number,
  height: number,
  previous?: WebGLTexture | null
): WebGLTexture {
  const { storage, format, type } = textureFormat(gl, data, width * height)
  const layout = previous && layouts.get(previous)
  const reuse =
    previous &&
    layout?.gl === gl &&
    layout.width === width &&
    layout.height === height &&
    layout.storage === storage &&
    layout.filter === filter
  const texture = reuse ? previous : allocateTexture(gl, filter)
  try {
    if (reuse) gl.bindTexture(gl.TEXTURE_2D, texture)
    else {
      gl.texStorage2D(gl.TEXTURE_2D, 1, storage, width, height)
      layouts.set(texture, { gl, width, height, storage, filter })
    }
    uploadRows(gl, data, width, height, format, type)
  } catch (error) {
    if (!reuse) gl.deleteTexture(texture)
    throw error
  } finally {
    gl.bindTexture(gl.TEXTURE_2D, null)
  }
  return texture
}

function uploadRows(
  gl: WebGL2RenderingContext,
  data: TextureData,
  width: number,
  height: number,
  format: number,
  type: number
): void {
  // Eight-byte rows satisfy every legal unpack alignment, including 8.
  const stride = data.byteLength / height
  const alignment = stride % 8 === 0 || height === 1 ? 1 : gl.getParameter(gl.UNPACK_ALIGNMENT)
  const adjust = stride % alignment !== 0
  // MapLibre may leave these on. Premultiplication would scale velocities by a
  // partial alpha and hide missing pixels; flipping would swap north and south.
  const premultiply = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL)
  const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
  if (adjust) gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  try {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, format, type, data)
  } finally {
    if (adjust) gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip)
  }
}
