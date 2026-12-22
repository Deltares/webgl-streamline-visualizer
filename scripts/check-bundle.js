import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

// The core consumer measured 18,528 bytes when this budget was last raised.
const budget = 19 * 1024
const { outputFiles } = await build({
  stdin: {
    // Re-export the class so tree shaking retains the consumer's public API.
    contents: "export { StreamlineVisualiser } from '@deltares/webgl-streamline-visualizer'",
    resolveDir: process.cwd()
  },
  bundle: true,
  minify: true,
  format: 'esm',
  write: false
})

const bytes = gzipSync(outputFiles[0].contents).byteLength
console.log(`Core bundle uses ${bytes} of ${budget} gzip bytes.`)
if (bytes > budget) {
  console.error(`Core bundle exceeds the gzip budget by ${bytes - budget} bytes.`)
  process.exitCode = 1
}
