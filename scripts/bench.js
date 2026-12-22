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
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr.trim())
  return result.stdout.trim()
}

function run(cwd) {
  const args = [
    'vp',
    'test',
    'run',
    '--config',
    'vitest.bench.config.ts',
    '--silent=false'
  ]
  if (values.filter) args.push('-t', values.filter)
  const result = spawnSync('npx', args, {
    cwd,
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
  const commit = git(root, 'rev-parse', '--short', ref)
  const dir = mkdtempSync(join(tmpdir(), 'streamline-bench-'))
  git(root, 'worktree', 'add', '--detach', dir, commit)
  try {
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
    cpSync(join(root, 'bench'), join(dir, 'bench'), { recursive: true })
    cpSync(
      join(root, 'vitest.bench.config.ts'),
      join(dir, 'vitest.bench.config.ts')
    )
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

const { commit, results } = values.ref
  ? runAt(values.ref)
  : { commit: git(root, 'rev-parse', '--short', 'HEAD'), results: run(root) }

const report = { commit, date: new Date().toISOString(), results }
if (values.out)
  writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`)

const base = values.compare
  ? JSON.parse(readFileSync(values.compare, 'utf8'))
  : null
if (base) console.log(`Comparing ${commit} against ${base.commit}.`)
printTable(results, base?.results)
