// Verified, end-to-end timings against synthetic prepared snapshots on a local filesystem.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repo = fileURLToPath(new URL('../', import.meta.url))
const base = 'fd37e227126881faa0df3f260186158c6046303b'
const mode = process.argv.slice(2)
assert(new Set(mode).size === mode.length && mode.every(x => ['--baseline-only', '--qq'].includes(x)))
const root = mkdtempSync(join(tmpdir(), 'wechat-hot-reload-'))
const warmups = 3, runs = 11, shards = 16, namesPerShard = 256, rows = 24
const owner = 'bench-owner', peer = 'bench-target', display = 'Fixture target'
const range = { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' }
const table = s => 'Msg_' + createHash('md5').update(s).digest('hex')
const engines = []

function buildBaseline() {
  const dir = join(root, 'base')
  mkdirSync(dir)
  const archive = join(root, 'source.tar')
  execFileSync('git', ['-C', repo, 'archive', '-o', archive, base, 'mcp', 'shared', 'scripts/build-mcp.cjs'])
  execFileSync('tar', ['-xf', archive, '-C', dir])
  symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  execFileSync(process.execPath, [join(dir, 'scripts/build-mcp.cjs')], { cwd: dir })
  return join(dir, 'build/mcp/server.cjs')
}

function create(path, populate) {
  const db = new DatabaseSync(path)
  try { db.exec('BEGIN'); populate(db); db.exec('COMMIT') } finally { db.close() }
}
function makeShard(path, number, marker = '') {
  create(path, db => {
    db.exec('CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY)')
    const name = db.prepare('INSERT INTO Name2Id(user_name) VALUES(?)')
    name.run(owner)
    for (let i = 1; i < namesPerShard; i++) name.run('shard-' + number + '-person-' + i)
    const sessions = [
      number === 0 ? peer : 'shard-' + number + '-person-1',
      'shard-' + number + '-person-40', 'shard-' + number + '-person-80',
      'unmapped-session-' + number,
    ]
    for (const session of sessions) {
      const msg = table(session)
      db.exec('CREATE TABLE ' + msg + '(local_id INTEGER PRIMARY KEY, server_id INTEGER, sort_seq INTEGER, local_type INTEGER, create_time INTEGER, real_sender_id INTEGER, message_content TEXT)')
      if (session !== peer) continue
      const insert = db.prepare('INSERT INTO ' + msg + ' VALUES(?,?,?,1,?,1,?)')
      for (let i = 1; i <= rows; i++) insert.run(i, 1000 + i, i, 1700000000 + i, marker + '-' + i)
    }
  })
}
function fixture(label, entry) {
  const dir = join(root, label), empty = join(dir, 'empty')
  mkdirSync(empty, { recursive: true })
  create(join(dir, 'contacts.sqlite'), db => {
    db.exec('CREATE TABLE contact(username TEXT PRIMARY KEY, nick_name TEXT, local_type INTEGER)')
    db.prepare('INSERT INTO contact VALUES(?,?,1)').run(peer, display)
  })
  create(join(dir, 'sessions.sqlite'), db => {
    db.exec('CREATE TABLE SessionTable(username TEXT PRIMARY KEY,last_timestamp INTEGER)')
    db.prepare('INSERT INTO SessionTable VALUES(?,?)').run(peer, 1700000024)
  })
  for (const marker of ['blue', 'gold']) makeShard(join(dir, marker + '.sqlite'), 0, marker)
  copyFileSync(join(dir, 'blue.sqlite'), join(dir, 'active.sqlite'))
  for (let i = 1; i < shards; i++) makeShard(join(dir, 'shard-' + i + '.sqlite'), i)
  const manifest = join(dir, 'manifest.json')
  function manifestContents(first) {
    const files = ['contacts.sqlite', 'sessions.sqlite', first, ...Array.from({ length: shards - 1 }, (_, i) => 'shard-' + (i + 1) + '.sqlite')]
    return JSON.stringify({ version: 1, sources: files.map((path, i) => ({ id: 'source-' + i, path, account: owner, platform: 'wechat' })) })
  }
  writeFileSync(manifest, manifestContents('active.sqlite'))
  return { label, entry, dir, empty, manifest, manifestContents, marker: 'blue', samples: {} }
}

function qqFixture(label, entry) {
  const dir = join(root, label), empty = join(dir, 'empty')
  mkdirSync(empty, { recursive: true })
  create(join(dir, 'messages.sqlite'), db => {
    db.exec(`CREATE TABLE group_msg_table("40001" INTEGER PRIMARY KEY,"40030" INTEGER,"40033" INTEGER,"40050" INTEGER,"40013" INTEGER,"40800" BLOB);
      WITH RECURSIVE ids(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<100000)
      INSERT INTO group_msg_table SELECT i,100+(i%1000),5,i,0,NULL FROM ids`)
  })
  for (const name of ['blue', 'gold']) create(join(dir, name + '.sqlite'), db => {
    db.exec('CREATE TABLE group_list("60001" INTEGER PRIMARY KEY,"60007" TEXT)')
    db.prepare('INSERT INTO group_list VALUES(100,?)').run(name)
  })
  copyFileSync(join(dir, 'blue.sqlite'), join(dir, 'groups.sqlite'))
  const manifest = join(dir, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: ['messages','groups'].map(id =>
    ({ id, platform: 'qq', account: '123', path: id + '.sqlite' })) }))
  return { label, entry, dir, empty, manifest, samples: {} }
}

async function start(engine) {
  const args = [engine.entry, '--manifest', engine.manifest, '--account', owner, '--state-dir', join(engine.dir, 'state'), '--timezone', 'UTC']
  const transport = new StdioClientTransport({ command: process.execPath, args, cwd: engine.dir, stderr: 'pipe',
    env: { PATH: engine.empty, Path: engine.empty, HOME: engine.empty, USERPROFILE: engine.empty, APPDATA: engine.empty, LOCALAPPDATA: engine.empty } })
  transport.stderr.on('data', () => {})
  const client = new Client({ name: 'verified-hot-reload-bench', version: '1' })
  try { await client.connect(transport, { timeout: 10000 }) } catch (error) { await transport.close(); throw error }
  engine.client = client
}
async function call(engine, name, args) {
  const reply = await engine.client.callTool({ name, arguments: args }, undefined, { timeout: 10000 })
  assert.equal(reply.structuredContent?.success, true, name + ': ' + (reply.structuredContent?.error?.code || 'no result'))
  return reply.structuredContent.data
}
async function find(engine) {
  const { chats } = await call(engine, 'find_chats', { query: display, limit: 1 })
  assert.equal(chats.length, 1)
  assert.equal(chats[0].display_name, display)
  engine.chatId = chats[0].id
}
async function read(engine, marker) {
  const { messages } = await call(engine, 'read_messages', { chat_ids: [engine.chatId], range, direction: 'asc', limit: rows, format: 'normalized' })
  assert.deepEqual(messages.map(r => r.text), Array.from({ length: rows }, (_, i) => marker + '-' + (i + 1)))
}
async function sample(name, prepare, run) {
  for (let i = 0; i < warmups + runs; i++) {
    for (const e of (i % 2 ? engines.slice().reverse() : engines)) {
      const arg = prepare(e, i)
      const before = performance.now()
      await run(e, arg)
      const elapsed = performance.now() - before
      if (i >= warmups) (e.samples[name] ??= []).push(elapsed)
    }
  }
}
function summary(samples) {
  return Object.fromEntries(Object.entries(samples).map(([key, values]) => {
    values.sort((a,b) => a-b)
    const ms = n => Number(values[n].toFixed(3))
    return [key, { median_ms: ms(Math.floor(values.length / 2)), p90_ms: ms(Math.ceil(values.length * .9) - 1) }]
  }))
}

async function wechatMeasurements() {
  for (const e of engines) { await find(e); await read(e, e.marker) }
  await sample('warm_find', () => {}, e => find(e))
  await sample('warm_read', () => {}, e => read(e, e.marker))
  const alternate = e => e.marker === 'blue' ? 'gold' : 'blue'
  await sample('replace_one_shard_find_and_read', e => {
    const marker = alternate(e)
    copyFileSync(join(e.dir, marker + '.sqlite'), join(e.dir, 'next.sqlite'))
    return marker
  }, async (e, marker) => {
    renameSync(join(e.dir, 'next.sqlite'), join(e.dir, 'active.sqlite'))
    await find(e); await read(e, marker)
    e.marker = marker
  })
  for (const e of engines) {
    if (e.label !== 'base') continue
    const previous = e.marker
    writeFileSync(e.manifest + '.tmp', e.manifestContents(alternate(e) + '.sqlite'))
    renameSync(e.manifest + '.tmp', e.manifest)
    await read(e, previous) // Establish that the original connection still holds the old grant.
    writeFileSync(e.manifest + '.tmp', e.manifestContents('active.sqlite'))
    renameSync(e.manifest + '.tmp', e.manifest)
  }
  await sample('manifest_repoint_find_and_read', e => {
    const marker = alternate(e)
    writeFileSync(e.manifest + '.tmp', e.manifestContents(marker + '.sqlite'))
    return marker
  }, async (e, marker) => {
    renameSync(e.manifest + '.tmp', e.manifest)
    if (e.label === 'base') { await e.client.close(); await start(e) }
    await find(e); await read(e, marker)
    e.marker = marker
  })
}

async function qqMeasurements() {
  await sample('replace_group_metadata_find', (e, i) => {
    const name = i % 2 === 0 ? 'gold' : 'blue'
    copyFileSync(join(e.dir, name + '.sqlite'), join(e.dir, 'next.sqlite'))
    return name
  }, async (e, name) => {
    renameSync(join(e.dir, 'next.sqlite'), join(e.dir, 'groups.sqlite'))
    const { chats } = await call(e, 'qq_find_chats', { query: name })
    assert.equal(chats.length, 1)
    assert.equal(chats[0].name, name)
    assert.equal(chats[0].message_count, 100)
  })
}

try {
  const qq = mode.includes('--qq')
  const make = qq ? qqFixture : fixture
  engines.push(make('base', buildBaseline()))
  if (!mode.includes('--baseline-only')) engines.push(make('current', join(repo, 'build/mcp/server.cjs')))
  for (const e of engines) await start(e)
  if (qq) await qqMeasurements()
  else await wechatMeasurements()
  console.log(JSON.stringify({ base, node: process.version, platform: process.platform + '/' + process.arch,
    warmups, runs, ...(qq ? { groups: 1000, message_rows: 100000 } :
      { message_shards: shards, name_rows_per_shard: namesPerShard, matched_messages: rows }),
    results: Object.fromEntries(engines.map(e => [e.label, summary(e.samples)])) }, null, 2))
} finally {
  try { await Promise.all(engines.map(e => e.client?.close())) }
  finally { rmSync(root, { recursive: true, force: true }) }
}
