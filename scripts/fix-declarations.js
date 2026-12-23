// Adds file extensions to the relative imports in dist/**/*.d.ts. The sources
// omit them and tsc copies the specifiers as they are, but TypeScript projects
// with `moduleResolution` set to `node16` or `nodenext` require them.

import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const dist = resolve(import.meta.dirname, '..', 'dist')

function withExtension(file, specifier) {
  const target = join(dirname(file), specifier)
  if (existsSync(`${target}.d.ts`)) return `${specifier}.js`
  if (existsSync(join(target, 'index.d.ts'))) return `${specifier}/index.js`
  throw new Error(`Cannot resolve '${specifier}' in ${file}.`)
}

for (const name of globSync('**/*.d.ts', { cwd: dist })) {
  const file = join(dist, name)
  const source = readFileSync(file, 'utf8')
  const fixed = source.replace(
    /(\bfrom |\bimport\()(['"])(\.[^'"]*?)(?:\.js)?\2/g,
    (_, start, quote, specifier) =>
      `${start}${quote}${withExtension(file, specifier)}${quote}`
  )
  // The `@/` alias only exists in this repository.
  if (/(from |import\()['"]@\//.test(fixed)) {
    throw new Error(`${file} imports from the internal alias '@/'.`)
  }
  if (fixed !== source) writeFileSync(file, fixed)
}
