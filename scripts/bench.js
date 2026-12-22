// Runs the GPU benchmarks in bench/ and writes their results as JSON.
//
//   node scripts/bench.js [--out file.json] [--ref <git ref>] [--compare base.json]
//                         [--filter <test name pattern>]
//
// --ref runs the current bench/ files against another commit, in a temporary
// worktree, so a change can be measured before and after. Run with --ref first
// and --compare against its output second, on the same machine.

import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    ref: { type: 'string' },
    compare: { type: 'string' },
    filter: { type: 'string' }
  }
})

const root = resolve(import.meta.dirname, '..')
const vp = join(root, 'node_modules', 'vite-plus', 'bin', 'vp')
// Shared fixtures outside bench/ that the benchmarks import.
const sharedFiles = ['vitest.bench.config.ts', 'tests/utils/geographic.ts']

/** A JSON file inside the working directory, as given on the command line. */
function jsonPath(value) {
  const cwd = process.cwd()
  const path = resolve(cwd, value)
  if (!path.startsWith(cwd + sep) || extname(path) !== '.json') {
    throw new Error('Expected a .json file inside the working directory.')
  }
  return path
}

/** The full hash of the commit a ref names, rejecting anything option-like. */
function commitOf(ref) {
  if (!/^\w[\w./@^~{}-]*$/.test(ref)) throw new Error('Invalid git ref.')
  const hash = git(
    root,
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${ref}^{commit}`
  )
  if (!/^[0-9a-f]{40,64}$/.test(hash)) throw new Error('Invalid git ref.')
  return hash
}

function shortHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value)
    ? value.slice(0, 7)
    : 'unknown'
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' }) // NOSONAR - developer-only script: git's location differs per machine, so it comes from the developer's own PATH
  if (result.status !== 0) throw new Error(result.stderr.trim())
  return result.stdout.trim()
}

function run(cwd) {
  const args = [
    vp,
    'test',
    'run',
    '--config',
    'vitest.bench.config.ts',
    '--silent=false'
  ]
  // The config reads the filter, so no option value reaches the command line.
  const env = { ...process.env, BENCH_FILTER: values.filter ?? '' }
  const result = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  const output = `${result.stdout}${result.stderr}`
  if (result.status !== 0) {
    console.error(output)
    throw new Error(`Benchmark run failed with exit code ${result.status}.`)
  }
  const results = {}
  for (const line of output.split('\n')) {
    if (!line.startsWith('BENCH ')) continue
    const { name, value } = JSON.parse(line.slice('BENCH '.length))
    results[name] = value
  }
  return results
}

function runAt(ref) {
  const commit = commitOf(ref)
  const dir = mkdtempSync(join(tmpdir(), 'streamline-bench-'))
  git(root, 'worktree', 'add', '--detach', dir, commit)
  try {
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
    cpSync(join(root, 'bench'), join(dir, 'bench'), { recursive: true })
    for (const file of sharedFiles) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      cpSync(join(root, file), join(dir, file))
    }
    return { commit, results: run(dir) }
  } finally {
    git(root, 'worktree', 'remove', '--force', dir)
  }
}

function median(result) {
  return typeof result === 'object' ? result.total.median : undefined
}

function printTable(results, base) {
  const rows = Object.entries(results).filter(
    ([, value]) => typeof value === 'object'
  )
  const width = Math.max(...rows.map(([name]) => name.length))
  for (const [name, value] of Object.entries(results)) {
    if (typeof value !== 'object') console.log(`${name}: ${value}`)
  }
  const header = base
    ? ['base ms', 'this ms', 'speedup']
    : ['median ms', 'p95 ms']
  console.log(
    `${'case'.padEnd(width)}  ${header.map(h => h.padStart(9)).join('  ')}`
  )
  for (const [name, value] of rows) {
    const cells = base
      ? [median(base[name]), value.total.median]
      : [value.total.median, value.total.p95]
    const formatted = cells.map(c =>
      (c === undefined ? '-' : c.toFixed(3)).padStart(9)
    )
    if (base) {
      const [before, after] = cells
      formatted.push(
        (before > 0 && after > 0
          ? `${(before / after).toFixed(2)}x`
          : '-'
        ).padStart(9)
      )
    }
    console.log(`${name.padEnd(width)}  ${formatted.join('  ')}`)
  }
}

// Check the file arguments before the (long) benchmark run.
const outPath = values.out ? jsonPath(values.out) : null
const base = values.compare
  ? JSON.parse(readFileSync(jsonPath(values.compare), 'utf8'))
  : null

const { commit, results } = values.ref
  ? runAt(values.ref)
  : { commit: git(root, 'rev-parse', 'HEAD'), results: run(root) }

const report = { commit, date: new Date().toISOString(), results }
if (outPath) writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`)

if (base) {
  console.log(
    `Comparing ${shortHash(commit)} against ${shortHash(base.commit)}.`
  )
}
printTable(results, base?.results)
