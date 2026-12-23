import { resolve } from 'node:path'
import { defineConfig } from 'vite-plus'
import viteGlslPlugin from 'vite-plugin-glsl'

function resolveRelativePath(relative: string): string {
  return resolve(import.meta.dirname, relative)
}

export default defineConfig({
  // public/ is for the examples; it should not end up in the package.
  publicDir: false,
  plugins: [
    viteGlslPlugin({
      include: ['**/*.frag.glsl', '**/*.vert.glsl'],
      minify: true
    })
  ],
  build: {
    lib: {
      // One entry per subpath in the `exports` of package.json.
      entry: {
        'webgl-streamline-visualizer': resolveRelativePath('src/index.ts'),
        maplibre: resolveRelativePath('src/maplibre.ts'),
        wms: resolveRelativePath('src/wms.ts')
      },
      // Only build ES module, this library is only relevant for use in the
      // browser.
      formats: ['es']
    },
    rolldownOptions: {
      external: ['maplibre-gl', 'geotiff'],
      output: {
        preserveModules: true,
        preserveModulesRoot: resolveRelativePath('src'),
        entryFileNames: '[name].js'
      }
    }
  },
  resolve: {
    alias: {
      '@': resolveRelativePath('./src')
    }
  }
})
