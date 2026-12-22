import { defineConfig } from 'vite-plus'
import { playwright } from 'vite-plus/test/browser-playwright'
import { resolve } from 'node:path'
import viteGlslPlugin from 'vite-plugin-glsl'

// Benchmarks run in Chromium on the hardware GPU. Without these flags headless
// Chromium falls back to SwiftShader, which measures the CPU instead.
const gpuArgs = process.env['BENCH_SOFTWARE_GL']
  ? []
  : ['--enable-gpu', '--ignore-gpu-blocklist', ...angleArgs()]

function angleArgs(): string[] {
  if (process.platform === 'darwin') return ['--use-angle=metal']
  if (process.platform === 'win32') return ['--use-angle=d3d11']
  return ['--use-angle=vulkan']
}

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
    include: ['bench/**/*.bench.ts'],
    // Set by scripts/bench.js --filter: run only tests whose names match.
    testNamePattern: process.env['BENCH_FILTER'] || undefined,
    testTimeout: 10 * 60 * 1000,
    fileParallelism: false,
    browser: {
      enabled: true,
      screenshotFailures: false,
      provider: playwright({ launchOptions: { args: gpuArgs } }),
      instances: [{ browser: 'chromium' }],
      headless: true
    }
  }
})
