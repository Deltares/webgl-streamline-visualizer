// Packs the library as for publishing, unpacks it into a temporary consumer
// project, and checks each entry point there: its runtime exports, its types
// and which peer dependencies it needs. Run `npm run build` first.

import { deepStrictEqual } from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const name = '@deltares/webgl-streamline-visualizer'
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')

// `needs` are the peer dependencies that must be installed to use an entry
// point: for its types, or to load it.
const entries = [
  {
    path: name,
    needs: [],
    values: [
      'Color',
      'Colormap',
      'CurvilinearGrid',
      'CurvilinearVelocityField',
      'GeographicArrowVisualiser',
      'GeographicStreamlineVisualiser',
      'MAX_NESTED_FIELDS',
      'MISSING_FLOAT_SENTINEL',
      'NestedVelocityField',
      'RegularVelocityChunk',
      'StreamlineStyle',
      'StreamlineVisualiser',
      'TrailParticleShape',
      'VelocityImage'
    ],
    types: [
      'ArrowCalmStyle',
      'BoundingBoxScaling',
      'CurvilinearGridOptions',
      'CurvilinearLocation',
      'FloatVelocityEncoding',
      'GeographicArrowOptions',
      'GeographicArrowView',
      'GeographicVelocityField',
      'GeographicView',
      'PlanarVelocityEncoding',
      'ProjectionShaderData',
      'ProjectionUniformData',
      'RG8VelocityEncoding',
      'RegularGrid',
      'RegularGridCrs',
      'SingleVelocityField',
      'SpawnTable',
      'StreamlineVelocityField',
      'StreamlineVisualiserOptions',
      'TrailParticleOptions',
      'VelocityField',
      'VelocityTextureEncoding',
      'VelocityTextureField'
    ]
  },
  {
    path: `${name}/maplibre`,
    needs: ['maplibre-gl'],
    values: ['GeographicArrowLayer', 'GeographicStreamlineLayer'],
    types: ['GeographicArrowLayerOptions', 'GeographicStreamlineLayerOptions']
  },
  {
    path: `${name}/wms`,
    needs: ['geotiff', 'maplibre-gl'],
    values: [
      'WMSStreamlineLayer',
      'fetchWMSAvailableTimesAndElevations',
      'fetchWMSColormap',
      'fetchWMSVelocityField'
    ],
    types: [
      'EnsembleSelection',
      'TransformRequestFunction',
      'WMSStreamlineLayerOptions',
      'WMSVelocityFieldOptions'
    ]
  }
]

// Combines the entry points as an application does. Values that cross them must
// have the same type on both sides.
const usage = `
import { Map } from 'maplibre-gl'
import { Colormap, StreamlineStyle, StreamlineVisualiser, type VelocityImage } from '${name}'
import { GeographicStreamlineLayer } from '${name}/maplibre'
import { WMSStreamlineLayer, fetchWMSColormap, fetchWMSVelocityField } from '${name}/wms'

export async function use(map: Map, options: ConstructorParameters<typeof WMSStreamlineLayer>[1]) {
  const colormap: Colormap = await fetchWMSColormap('', '')
  const image: VelocityImage = await fetchWMSVelocityField('', '', {
    time: '', boundingBox: [0, 0, 1, 1], width: 1, height: 1
  })
  map.addLayer(new GeographicStreamlineLayer('geographic', {
    numParticles: 1,
    colormap,
    visualiserOptions: {
      style: StreamlineStyle.LightParticlesOnMagnitude,
      particleSize: 1, speedFactor: 1, fadeAmountPerSecond: 1,
      maxDisplacement: 1, maxAge: 1
    }
  }))
  const layer = new WMSStreamlineLayer('wms', options)
  map.addLayer(layer)
  const visualiser: StreamlineVisualiser | null = layer.visualiser
  visualiser?.setVelocityImage(image, true)
  // @ts-expect-error Fails if the types silently resolve to \`any\`.
  layer.missing()
}
`

const project = realpathSync(mkdtempSync(join(tmpdir(), 'streamline-consumer-')))
const modules = join(project, 'node_modules')

function run(command, args, cwd = project) {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8' })
  } catch (error) {
    throw new Error(`${command} failed:\n${error.stdout}${error.stderr}`, {
      cause: error
    })
  }
}

function setPeers(peers) {
  for (const peer of ['geotiff', 'maplibre-gl']) {
    rmSync(join(modules, peer), { force: true })
  }
  for (const peer of peers) {
    symlinkSync(join(root, 'node_modules', peer), join(modules, peer), 'junction')
  }
}

function checkTypes(source) {
  writeFileSync(join(project, 'consumer.ts'), source)
  for (const moduleResolution of ['bundler', 'nodenext']) {
    writeFileSync(
      join(project, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: moduleResolution === 'bundler' ? 'ESNext' : 'NodeNext',
          moduleResolution,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: []
        },
        files: ['consumer.ts']
      })
    )
    run(process.execPath, [tsc, '-p', 'tsconfig.json'])
  }
}

/** The declaration files of this package that an entry point refers to. */
function declarationGraph(file, seen = new Set()) {
  if (seen.has(file)) return seen
  seen.add(file)
  const source = readFileSync(file, 'utf8')
  for (const [, specifier] of source.matchAll(/(?:from |import\(|import )['"]([^'"]+)/g)) {
    if (specifier.startsWith('.')) {
      declarationGraph(
        join(dirname(file), specifier.replace(/\.js$/, '.d.ts')),
        seen
      )
    } else {
      seen.add(specifier)
    }
  }
  return seen
}

try {
  // npm 12 returns an object keyed by package name, older versions an array.
  const packed = JSON.parse(
    run(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', project],
      root
    )
  )
  const [{ filename }] = Object.values(packed)
  const installed = join(modules, name)
  mkdirSync(installed, { recursive: true })
  run('tar', [
    '-xzf',
    filename,
    '-C',
    join('node_modules', name),
    '--strip-components=1'
  ])
  writeFileSync(join(project, 'package.json'), '{ "type": "module" }')

  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
  deepStrictEqual(manifest.dependencies ?? {}, {})
  deepStrictEqual(
    Object.keys(manifest.exports).map(key => join(name, key)),
    entries.map(({ path }) => path)
  )

  for (const { path, needs, values, types } of entries) {
    // With only the documented peer dependencies installed.
    setPeers(needs)

    // A bundle resolves all imports, including those of unused modules.
    await build({
      stdin: { contents: `export * from '${path}'`, resolveDir: project },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      logLevel: 'silent',
      write: false
    })

    const script = `console.log(JSON.stringify(Object.keys(await import('${path}'))))`
    const found = JSON.parse(
      run(process.execPath, ['--input-type=module', '-e', script])
    )
    deepStrictEqual(found.sort(), values, `Unexpected exports of ${path}.`)

    checkTypes(
      `import { ${values.join(', ')} } from '${path}'\n` +
        `import type { ${types.join(', ')} } from '${path}'\n` +
        `export const values = [${values.join(', ')}]\n` +
        `export type Types = [${types.join(', ')}]\n` +
        `// @ts-expect-error Fails if the types silently resolve to \`any\`.\n` +
        `export const number: number = ${values[0]}\n`
    )

    // skipLibCheck hides unresolved imports in declarations.
    const entry = manifest.exports[path.replace(name, '.')]
    const graph = declarationGraph(join(installed, entry.types))
    const external = [...graph].filter(file => !file.startsWith(installed))
    const undocumented = external.filter(file => !needs.includes(file))
    deepStrictEqual(undocumented, [], `Undocumented type imports in ${path}.`)
    console.log(`${path}: ${values.length} values, ${types.length} types.`)
  }

  setPeers(['geotiff', 'maplibre-gl'])
  checkTypes(usage)

  // Entry points share their modules, so a class has one identity in all.
  run(process.execPath, [
    '--input-type=module',
    '-e',
    `import { Colormap } from '${name}'
    import { fetchWMSColormap } from '${name}/wms'
    globalThis.fetch = async () =>
      Response.json({ legend: [{ lowerValue: 0, color: '#ff0000' }] })
    const colormap = await fetchWMSColormap('https://example.test', 'layer')
    if (!(colormap instanceof Colormap)) throw new Error('Duplicate Colormap.')`
  ])
  console.log('Combined use of all entry points works.')
} finally {
  rmSync(project, { recursive: true, force: true })
}
