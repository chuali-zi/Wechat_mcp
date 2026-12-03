// Run from a checkout with complete Git history and the locked dependencies installed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import sharp from 'sharp'

const repo = fileURLToPath(new URL('../', import.meta.url))
const base = 'a3a92bc094894a2d0b9adecff3451e7df16b9df4'
const args = process.argv.slice(2)
assert(new Set(args).size === args.length && args.every(x => ['--baseline-only', '--single-shard'].includes(x)))
const root = mkdtempSync(join(tmpdir(), 'wechat-attachment-bench-'))
const empty = join(root, 'empty'), manifest = join(root, 'sources.json')
const owner = 'fixture-self', chats = ['fixture-sparse', 'fixture-dense']
const range = { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' }
const count = 32, spacing = 64, shards = args.includes('--single-shard') ? 1 : 6, warmups = 3, runs = 11
const md5 = input => createHash('md5').update(input).digest('hex')
const engines = []

function build(label) {
  const work = join(root, label + '-build'), archive = join(root, 'source.tar')
  mkdirSync(work)
  const sources = ['mcp', 'shared', 'scripts/build-mcp.cjs']
  if (label === 'base') {
    execFileSync('git', ['-C', repo, 'archive', '-o', archive, base, ...sources])
    execFileSync('tar', ['-xf', archive, '-C', work])
  } else {
    mkdirSync(join(work, 'scripts'))
    for (const source of sources) cpSync(join(repo, source), join(work, source), { recursive: true })
  }
  symlinkSync(join(repo, 'node_modules'), join(work, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  execFileSync(process.execPath, [join(work, 'scripts/build-mcp.cjs')], { cwd: work })
  return join(work, 'build/mcp/server.cjs')
}

function database(name, populate) {
  const db = new DatabaseSync(join(root, name + '.sqlite'))
  try {
    db.exec('BEGIN')
    populate(db)
    db.exec('COMMIT')
  } finally { db.close() }
}
async function fixture() {
  mkdirSync(empty)
  const png = await sharp({ create: { width: 192, height: 128, channels: 3, background: '#6544a0' } }).png().toBuffer()
  const file = Buffer.from('Synthetic attachment\n')
  const descriptors = []
  function addSource(id, role, populate) {
    database(id, populate)
    descriptors.push({ id, role, path: id + '.sqlite', account: owner, platform: 'wechat' })
  }
  const expected = []
  for (let i = 0; i < count; i++) {
    const image = i % 2 === 0, available = i % 4 !== 3
    const hash = available ? md5(image ? png : file) : md5('absent' + i)
    expected.push({ image, available, hash, name: 'minutes-' + i + '.txt' })
  }
  addSource('messages', 'message', db => {
    db.exec('CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY)')
    for (const name of [owner, ...chats]) db.prepare('INSERT INTO Name2Id VALUES(?)').run(name)
    for (const [index, chat] of chats.entries()) {
      const table = 'Msg_' + md5(chat), stride = index === 0 ? spacing : 1
      db.exec('CREATE TABLE ' + table + '(local_id INTEGER PRIMARY KEY,server_id INTEGER,sort_seq INTEGER,local_type INTEGER,create_time INTEGER,real_sender_id INTEGER,message_content TEXT)')
      db.exec('CREATE INDEX time_' + index + ' ON ' + table + '(create_time,sort_seq,local_id)')
      const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?,?,1,?)')
      for (let n = 1; n <= stride * count; n++) {
        const item = n % stride ? undefined : expected[n / stride - 1]
        const type = !item ? 1 : item.image ? 3 : 49
        let body = 'ordinary fixture message'
        if (item?.image) body = '<msg><img origmd5="' + item.hash + '" md5="' + item.hash + '"/></msg>'
        else if (item) body = '<appmsg><type>6</type><title>' + item.name + '</title><appattach><md5>' + item.hash + '</md5><fileext>txt</fileext></appattach></appmsg>'
        insert.run(n, 100000 * (index + 1) + n, n, type, 1700000000 + n, body)
      }
    }
  })
  addSource('contacts', 'contact', db => {
    db.exec('CREATE TABLE contact(username TEXT PRIMARY KEY,nick_name TEXT,local_type INTEGER)')
    for (const chat of chats) db.prepare('INSERT INTO contact VALUES(?,?,1)').run(chat, chat)
  })
  for (let n = 0; n < shards; n++) {
    addSource('asset-' + n, 'assets', db => {
      db.exec('CREATE TABLE prepared_asset(md5 TEXT PRIMARY KEY,mime_type TEXT,content BLOB)')
      if (n === shards - 1) {
        const insert = db.prepare('INSERT INTO prepared_asset VALUES(?,?,?)')
        insert.run(md5(png), 'image/png', png)
        insert.run(md5(file), 'text/plain', file)
      }
    })
  }
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: descriptors }))
  return { expected, file, png }
}

async function start(label, entry) {
  const client = new Client({ name: 'attachment-bench', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath, cwd: empty, stderr: 'pipe',
    args: [entry, '--manifest', manifest, '--account', owner, '--timezone', 'UTC', '--state-dir', join(root, label + '-state')],
    env: { PATH: empty, Path: empty, HOME: empty, USERPROFILE: empty, LOCALAPPDATA: empty, APPDATA: empty } })
  transport.stderr.on('data', () => {})
  try { await client.connect(transport) } catch (error) { await transport.close(); throw error }
  const engine = { label, client, chatIds: [], messageIds: [], samples: {}, first: {}, normalizedRows: {} }
  engines.push(engine)
  for (const chat of chats) {
    const { data } = await call(engine, 'find_chats', { query: chat, limit: 1 })
    assert.equal(data.chats[0]?.display_name, chat)
    engine.chatIds.push(data.chats[0].id)
  }
}
async function call(engine, name, args) {
  const result = await engine.client.callTool({ name, arguments: args }, undefined, { timeout: 30000 })
  assert.equal(result.structuredContent?.success, true, name + ': ' + result.structuredContent?.error?.code)
  return { ...result.structuredContent, blocks: result.content }
}

async function list(engine, chatIndex, expected) {
  // The same public arguments, including cursor-only followups, are accepted by both versions.
  let args = { chat_id: engine.chatIds[chatIndex], range, direction: 'asc', limit: 12, max_chars: 200000 }
  const messages = []
  let finalCoverage
  do {
    const page = await call(engine, 'list_attachments', args)
    finalCoverage = page.coverage
    messages.push(...page.data.messages)
    args = page.coverage.next_cursor && { cursor: page.coverage.next_cursor }
  } while (args)
  assert.deepEqual(messages.map(m => [m.type, m.attachment.md5, m.attachment.downloaded, m.attachment.name]),
    expected.map(v => [v.image ? 'image' : 'file', v.hash, v.available, v.image ? undefined : v.name]))
  const times = messages.map(m => new Date(m.sent_at).getTime() / 1000)
  const stride = chatIndex === 0 ? spacing : 1
  assert.deepEqual(times, expected.map((_, i) => 1700000000 + (i + 1) * stride))
  const ids = messages.map(m => m.id)
  assert.equal(new Set(ids).size, expected.length)
  engine.messageIds[chatIndex] ??= ids
  assert.deepEqual(ids, engine.messageIds[chatIndex])
  assert.equal(finalCoverage.scan_complete, true)
  engine.normalizedRows[chats[chatIndex]] = finalCoverage.progress[0].scanned_count
  engine.example ??= messages.slice(0, 2)
}

async function sample(metric, action) {
  for (let i = 0; i <= warmups + runs; i++) {
    for (const engine of (i % 2 ? [...engines].reverse() : engines)) {
      const start = performance.now()
      await action(engine)
      const ms = performance.now() - start
      if (i === 0) engine.first[metric] = ms
      else if (i > warmups) (engine.samples[metric] ??= []).push(ms)
    }
  }
}
function summary(engine) {
  const round = ms => Number(ms.toFixed(2))
  return Object.fromEntries(Object.entries(engine.samples).map(([metric, values]) => {
    const sorted = values.toSorted((a,b) => a - b)
    return [metric, { first_ms: round(engine.first[metric]), median_ms: round(sorted[Math.floor(sorted.length / 2)]),
      p90_ms: round(sorted[Math.ceil(sorted.length * .9) - 1]) }]
  }))
}
try {
  const { expected, file, png } = await fixture()
  await start('base', build('base'))
  if (!args.includes('--baseline-only')) await start('current', build('current'))
  await sample('sparse_list', e => list(e, 0, expected))
  await sample('dense_list', e => list(e, 1, expected))
  if (engines.length === 2) assert.deepEqual(engines[0].messageIds, engines[1].messageIds)
  await sample('image_preview', async e => {
    const image = await call(e, 'get_media', { message_id: e.example[0].id, representation: 'image', quality: 'preview' })
    const block = image.blocks.find(b => b.type === 'image')
    assert.equal(block?.mimeType, 'image/jpeg')
    assert.deepEqual([image.data.width, image.data.height], [192, 128])
    assert.ok(Buffer.from(block.data, 'base64').length > 0)
  })
  await sample('file_export', async e => {
    const result = await call(e, 'get_attachment', { attachment_id: e.example[1].attachment.id })
    assert.deepEqual(readFileSync(result.data.local_path), file)
  })
  for (const e of engines) {
    const image = await call(e, 'get_media', { message_id: e.example[0].id, representation: 'image', quality: 'original' })
    assert.deepEqual(Buffer.from(image.blocks.find(b => b.type === 'image').data, 'base64'), png)
    const preview = await call(e, 'get_media', { message_id: e.example[0].id, representation: 'image', quality: 'preview' })
    const block = preview.blocks.find(b => b.type === 'image')
    const { data, info } = await sharp(Buffer.from(block.data, 'base64')).raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([info.width, info.height], [192, 128])
    for (const [channel, expected] of [0x65, 0x44, 0xa0].entries()) assert.ok(Math.abs(data[channel] - expected) <= 3)
  }
  console.log(JSON.stringify({ base, node: process.version, platform: process.platform, arch: process.arch, warmups, runs,
    asset_shards: shards, sparse_rows: count * spacing, dense_rows: count, attachments_per_chat: count,
    processed_rows: Object.fromEntries(engines.map(e => [e.label, e.normalizedRows])),
    results: Object.fromEntries(engines.map(e => [e.label, summary(e)])) }, null, 2))
} finally {
  try { await Promise.all(engines.map(e => e.client.close())) } finally { rmSync(root, { recursive: true, force: true }) }
}
