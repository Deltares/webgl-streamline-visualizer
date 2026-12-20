import { createSpriteTexture } from '../../src/utils/particle-texture'

async function loadTexture(url: string): Promise<boolean> {
  const gl = new OffscreenCanvas(8, 8).getContext('webgl2')
  if (!gl) throw new Error('WebGL2 unavailable in worker')
  const texture = await createSpriteTexture(gl, {
    particleSize: 8,
    spriteUrl: new URL(url)
  })
  const loaded = gl.isTexture(texture) && gl.getError() === gl.NO_ERROR
  gl.deleteTexture(texture)
  return loaded
}

self.onmessage = (event: MessageEvent<string>) => {
  loadTexture(event.data).then(
    loaded => self.postMessage(loaded),
    error => self.postMessage(String(error))
  )
}
