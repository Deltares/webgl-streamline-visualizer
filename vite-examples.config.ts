import { resolve } from 'node:path'
import { defineConfig } from 'vite-plus'
import viteGlslPlugin from 'vite-plugin-glsl'

function resolveRelativePath(relative: string): string {
  return resolve(import.meta.dirname, relative)
}

export default defineConfig({
  base: '/webgl-streamline-visualizer/', // Base path for GitHub Pages
  plugins: [
    viteGlslPlugin({
      include: ['**/*.frag.glsl', '**/*.vert.glsl'],
      minify: true
    })
  ],
  build: {
    rolldownOptions: {
      input: {
        index: resolveRelativePath('index.html'),
        vortex: resolveRelativePath('examples/vortex.html'),
        vortex_sprite: resolveRelativePath('examples/vortex_sprites.html'),
        maplibre: resolveRelativePath('examples/maplibre.html'),
        maplibre_globe: resolveRelativePath('examples/maplibre_globe.html'),
        maplibre_arrows: resolveRelativePath('examples/maplibre_arrows.html'),
        maplibre_nested: resolveRelativePath('examples/maplibre_nested.html')
      }
    }
  },
  resolve: {
    alias: {
      '@': resolveRelativePath('./src')
    }
  }
})
