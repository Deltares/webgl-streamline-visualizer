import { defineConfig } from 'vite-plus'
import { playwright } from 'vite-plus/test/browser-playwright'
import { resolve } from 'node:path'
import viteGlslPlugin from 'vite-plugin-glsl'

export default defineConfig({
  plugins: [
    viteGlslPlugin({
      include: ['**/*.frag.glsl', '**/*.vert.glsl']
    })
  ],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src')
    }
  },
  test: {
    // Compiling shaders without a GPU, or on a busy machine, can take long.
    testTimeout: 60_000,
    browser: {
      enabled: true,
      screenshotFailures: false,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
      headless: true
    }
  }
})
