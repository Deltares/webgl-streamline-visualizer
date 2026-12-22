import { test } from 'vite-plus/test'
import { HEIGHT, WIDTH, createContext, report } from './utils'

test('environment', () => {
  const gl = createContext()
  const info = gl.getExtension('WEBGL_debug_renderer_info')
  const renderer: string = info
    ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
    : gl.getParameter(gl.RENDERER)
  report('renderer', renderer)
  report('drawing buffer', `${WIDTH}x${HEIGHT}`)
})
