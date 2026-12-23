import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const name = '@deltares/webgl-streamline-visualizer'

// `contents` re-exports the names, so tree shaking retains the public API. Peer
// dependencies stay external, so the budgets cover this library's own code;
// `imports` are the ones that the bundle may load, and how. MapLibre in
// `./maplibre` is used only for types.
const consumers = [
  {
    // 17,843 bytes when this budget was last changed.
    label: 'Core, StreamlineVisualiser only',
    contents: `export { StreamlineVisualiser } from '${name}'`,
    imports: [],
    budget: 19 * 1024
  },
  {
    // 55,103 bytes.
    label: 'Core, everything',
    contents: `export * from '${name}'`,
    imports: [],
    budget: 58 * 1024
  },
  {
    // 47,332 bytes.
    label: 'MapLibre, everything',
    contents: `export * from '${name}/maplibre'`,
    imports: [],
    budget: 50 * 1024
  },
  {
    // 26,219 bytes (was 24,413 bytes when geotiff was an external peer dependency).
    label: 'WMS, everything',
    contents: `export * from '${name}/wms'`,
    imports: ['maplibre-gl (import-statement)'],
    budget: 27 * 1024
  }
]

for (const { label, contents, imports, budget } of consumers) {
  const { outputFiles, metafile } = await build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    minify: true,
    format: 'esm',
    external: ['maplibre-gl'],
    metafile: true,
    write: false
  })
  const code = outputFiles[0].contents
  const bytes = gzipSync(code).byteLength
  console.log(
    `${label}: ${bytes} of ${budget} gzip bytes (${code.byteLength} minified).`
  )
  if (bytes > budget) {
    console.error(`${label} exceeds the gzip budget by ${bytes - budget} bytes.`)
    process.exitCode = 1
  }

  const [output] = Object.values(metafile.outputs)
  const found = output.imports.map(({ path, kind }) => `${path} (${kind})`).sort()
  if (found.join() !== imports.join()) {
    console.error(
      `${label} imports [${found.join(', ')}], expected [${imports.join(', ')}].`
    )
    process.exitCode = 1
  }
}
