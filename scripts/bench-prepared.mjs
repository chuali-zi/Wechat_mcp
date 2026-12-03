import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { chat, contactTargets, createFixture, dimensions, firstTime } from './bench/fixture.mjs'

const base = '15bfa98c113ec5dfd881420c350da4d90d48346d'
const repo = fileURLToPath(new URL('../', import.meta.url))
const runs = 15
const warmups = 3
const options = process.argv.slice(2)
assert(options.every(x => ['--compare', '--legacy-only'].includes(x)) && options.length <= 1)
const legacy = options.length > 0
const current = !options.includes('--legacy-only')
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'wechat-mcp-bench-')))
const python = process.env.BENCH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
const workers = []
const round = value => Number(value.toFixed(3))

function connect(program, args, env = process.env) {
  const child = spawn(program, args, { cwd: scratch, env, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exited = once(child, 'close')
  exited.catch(() => {})
  workers.push({ child, exited })
  let seq = 0
  return async function call(method, payload = {}) {
    const id = ++seq
    child.stdin.write(JSON.stringify({ id, method, payload }) + '\n')
    const timer = setTimeout(() => child.kill(), 30_000)
    try {
      for (;;) {
        const line = await lines.next()
        assert(!line.done, 'Benchmark worker stopped before returning a result')
        const msg = JSON.parse(line.value)
        if (msg.id !== id) continue
        assert(msg.result?.success === true, 'Benchmark reader failed: ' + (msg.result?.code || method))
        return msg.result
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

function startLegacy(fixture) {
  // Historical sources are fetched only from the current repository's object database.
  const archive = join(scratch, 'base.tar')
  writeFileSync(archive, execFileSync('git', ['-C', repo, 'archive', base, 'python/weflow_backend', 'python/wxtext']))
  execFileSync('tar', ['-xf', archive, '-C', scratch])
  const env = { ...process.env, PYTHONPATH: join(scratch, 'python'), PYTHONNOUSERSITE: '1' }
  const call = connect(python, ['-m', 'weflow_backend', '--state-dir', fixture.legacyState], env)
  return { call, setup: () => call('openPreparedData', { accountDir: fixture.accountRoot, mode: 'snapshot' }) }
}

async function startCurrent(fixture) {
  const { build } = await import('esbuild')
  const out = join(scratch, 'v2.cjs')
  await build({ entryPoints: [join(repo, 'scripts/bench/worker.ts')], platform: 'node', bundle: true, outfile: out, logLevel: 'silent' })
  const call = connect(process.execPath, [out, fixture.manifest])
  return { call, setup: () => call('benchReady') }
}

async function readPage(call, sessionId) {
  const present = sessionId === chat
  const { cursor } = await call('openMessageCursor', {
    sessionId, ascending: true, batchSize: dimensions.pageSize,
    beginTimestamp: firstTime + 8001, endTimestamp: firstTime + 9000
  })
  try {
    const { rows, hasMore } = await call('fetchMessageBatch', { cursor })
    assert.equal(hasMore, present)
    const ids = rows.map(row => Number(row.server_id))
    assert.deepEqual(ids, present ? Array.from({ length: dimensions.pageSize }, (_, i) => i + 8001) : [])
  } finally {
    await call('closeMessageCursor', { cursor })
  }
}

const tasks = {
  missingRoomShardScan: call => readPage(call, 'absent-synthetic-room'),
  contactLookup: async call => {
    const { contacts } = await call('getContactsCompact', { usernames: contactTargets })
    assert.deepEqual(contacts.map(c => c.username).sort(), contactTargets.slice().sort())
  },
  historicalPage: call => readPage(call, chat)
}

async function measure(fn) {
  const start = performance.now()
  await fn()
  return performance.now() - start
}

try {
  const fixture = createFixture(scratch)
  const tempDb = new DatabaseSync(':memory:')
  const sqliteVersion = tempDb.prepare('SELECT sqlite_version() AS v').get().v
  tempDb.close()
  const report = { units: 'ms', platform: process.platform + '/' + process.arch, node: process.version, sqlite: sqliteVersion,
    dimensions, base, warmups, measuredRuns: runs, results: {} }
  const engines = []
  if (legacy) {
    report.historicalRuntime = execFileSync(python, ['-c', 'import sqlite3, sys; print(sys.version.split()[0], sqlite3.sqlite_version)'], { encoding: 'utf8' }).trim()
    engines.push(['base', startLegacy(fixture)])
  }
  if (current) engines.push(['v2', await startCurrent(fixture)])
  const samples = {}
  for (const [name, engine] of engines) {
    await engine.setup()
    samples[name] = {}
    report.results[name] = {}
    for (const [task, execute] of Object.entries(tasks)) {
      const first = await measure(() => execute(engine.call))
      samples[name][task] = []
      report.results[name][task] = { firstInvocation: round(first) }
    }
  }
  // Alternate order to limit correlations with CPU scheduling and shared page caches.
  for (let i = 0; i < warmups + runs; i++) {
    for (const [name, { call }] of (i % 2 ? engines.slice().reverse() : engines)) {
      for (const [task, execute] of Object.entries(tasks)) {
        const value = await measure(() => execute(call))
        if (i >= warmups) samples[name][task].push(value)
      }
    }
  }
  for (const [name, series] of Object.entries(samples)) {
    for (const [task, values] of Object.entries(series)) {
      values.sort((a, b) => a - b)
      Object.assign(report.results[name][task], {
        median: round(values[Math.floor(runs / 2)]), p90: round(values[Math.ceil(runs * 0.9) - 1])
      })
    }
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  for (const { child, exited } of workers) {
    child.stdin.end()
    const timer = setTimeout(() => child.kill(), 2000)
    try { await exited } finally { clearTimeout(timer) }
  }
  rmSync(scratch, { recursive: true, force: true })
}
