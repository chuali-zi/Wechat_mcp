import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const server = fileURLToPath(new URL('../build/mcp/server.cjs', import.meta.url))
const range = { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' }
const peer = 'fixture-peer'
const table = 'Msg_' + createHash('md5').update(peer).digest('hex')
const qqChat = 'qq:12000:private:456'

function snapshot(path, setup) {
  const db = new DatabaseSync(path)
  try { setup(db) } finally { db.close() }
}

function wechat(path, label, count = 3) {
  snapshot(path, db => {
    db.exec(`CREATE TABLE contact(username TEXT PRIMARY KEY, nick_name TEXT, local_type INTEGER);
      CREATE TABLE SessionTable(username TEXT PRIMARY KEY, last_timestamp INTEGER);
      CREATE TABLE Name2Id(user_name TEXT);
      CREATE TABLE ${table}(local_id INTEGER PRIMARY KEY, server_id INTEGER, sort_seq INTEGER,
        local_type INTEGER, create_time INTEGER, real_sender_id INTEGER, message_content TEXT)`)
    db.prepare('INSERT INTO contact VALUES(?,?,1)').run(peer, label)
    db.prepare('INSERT INTO SessionTable VALUES(?,1700000003)').run(peer)
    db.prepare('INSERT INTO Name2Id VALUES(?)').run(peer)
    const insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,1,?,1,?)`)
    db.exec('BEGIN')
    for (let i = 1; i <= count; i++) insert.run(i, i + 100, i, 1700000000 + i, label + ' ' + i)
    db.exec('COMMIT')
  })
}

function qq(path, label) {
  snapshot(path, db => {
    db.exec('CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40030" INTEGER,"40033" INTEGER,"40050" INTEGER,"40013" INTEGER,"40800" BLOB)')
    // Three known two-byte text elements, following the tagged QQ text fixture in stdio.test.mjs.
    const insert = db.prepare('INSERT INTO c2c_msg_table VALUES(?,456,456,?,0,?)')
    for (let i = 1; i <= 3; i++) {
      const body = Buffer.concat([Buffer.from('82f6130ad0fc1501ea821602', 'hex'), Buffer.from(label + i)])
      insert.run(i, 1700000000 + i, body)
    }
  })
}

function publish(path, sources) {
  // Replacing the entire manifest also exercises readers that cache by inode.
  const data = typeof sources === 'string' ? sources : JSON.stringify({ version: 1, sources })
  writeFileSync(path + '.staging', data)
  renameSync(path + '.staging', path)
}

function redacted(value, root) {
  const text = JSON.stringify(value)
  for (const marker of [root, 'private-fixture-', 'PRIVATE-WX-', 'PRIVATE-QQ-', 'PRIVATE-NOTE']) {
    assert.ok(!text.includes(marker), 'a diagnostic disclosed fixture details')
  }
}

async function start(root, manifest) {
  const empty = join(root, 'empty')
  mkdirSync(empty)
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server, '--manifest', manifest, '--state-dir', join(root, 'state'), '--timezone', 'UTC'],
    cwd: empty, stderr: 'pipe', env: { PATH: empty, Path: empty, HOME: empty, APPDATA: empty, LOCALAPPDATA: empty, USERPROFILE: empty },
  })
  const logs = []
  transport.stderr.on('data', chunk => logs.push(chunk.toString()))
  const client = new Client({ name: 'hot-reload-test', version: '1' })
  try { await client.connect(transport) } catch (error) { await transport.close(); throw error }
  const call = (name, args = {}, options = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 10000, ...options })
  const ok = async (name, args) => {
    const result = await call(name, args)
    assert.equal(result.structuredContent?.success, true, name + ': ' + result.structuredContent?.error?.code)
    return result.structuredContent
  }
  const denied = async (name, args) => {
    const result = await call(name, args)
    assert.equal(result.isError, true, name)
    assert.equal(result.structuredContent?.success, false, name)
    redacted(result, root)
    return result.structuredContent.error.code
  }
  const inventory = async (name = 'list_sources') => {
    const state = (await ok(name)).data
    redacted(state, root)
    return state
  }
  const wxChat = async () => (await ok('find_chats', { query: peer })).data.chats[0].id
  const page = (chat) => ok('read_messages', { chat_ids: [chat], range, limit: 1, direction: 'asc' })
  const qqPage = () => ok('qq_read_messages', { chat_ids: [qqChat], range, limit: 1, direction: 'asc' })
  const pid = transport.pid
  assert.ok(pid > 0)
  return { call, ok, denied, inventory, wxChat, page, qqPage, async close() {
    try { assert.equal(transport.pid, pid) } finally { await client.close() }
    redacted(logs.join(''), root)
  } }
}

test('one stdio client follows snapshot replacements, manifest edits, and account selection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hot-reload-'))
  const manifest = join(root, 'private-fixture-manifest.json')
  const wx = { id: 'wx', account: 'alpha', platform: 'wechat', path: 'private-fixture-wx-a.db' }
  const chat = { id: 'qq', account: '12000', platform: 'qq', path: 'private-fixture-qq-a.db', chat_names: { [qqChat]: 'PRIVATE-QQ-A' } }
  let s
  try {
    wechat(join(root, wx.path), 'PRIVATE-WX-A')
    qq(join(root, chat.path), 'a')
    publish(manifest, [wx])
    s = await start(root, manifest)
    const original = await s.wxChat()
    const originalRevision = (await s.ok('inspect_schema', { source_id: 'wx' })).data.revision
    const firstWx = await s.page(original)
    assert.equal(firstWx.data.messages[0].text, 'PRIVATE-WX-A 1')
    await s.denied('qq_get_status')
    publish(manifest, [wx, chat])
    const qq1 = await s.qqPage()
    assert.equal(qq1.data.messages[0].text, 'a1')
    assert.equal((await s.ok('read_messages', { cursor: firstWx.coverage.next_cursor })).data.messages[0].text, 'PRIVATE-WX-A 2')
    const current = await s.inventory()
    assert.deepEqual(current.sources.map(source => source.id).sort(), ['qq','wx'])
    assert.equal(current.reload.state, 'ready')
    const wx1 = await s.page(original)
    publish(manifest, [chat, wx])
    const noOpSave = await s.inventory()
    assert.deepEqual(noOpSave.reload, current.reload)
    const noChange = await s.inventory('refresh_sources')
    assert.deepEqual([noChange.reload.added, noChange.reload.updated, noChange.reload.removed], [0, 0, 0])
    assert.equal(noChange.reload.generation, current.reload.generation)
    assert.equal((await s.ok('inspect_schema', { source_id: 'wx', revision: originalRevision })).data.revision, originalRevision)
    assert.equal((await s.ok('read_messages', { cursor: wx1.coverage.next_cursor })).data.messages[0].text, 'PRIVATE-WX-A 2')
    assert.equal((await s.ok('qq_read_messages', { cursor: qq1.coverage.next_cursor })).data.messages[0].text, 'a2')

    const renamed = { ...chat, chat_names: { [qqChat]: 'PRIVATE-QQ-B' } }
    publish(manifest, [wx, renamed])
    assert.equal((await s.ok('qq_find_chats', { query: 'PRIVATE-QQ-B' })).data.chats[0].display_name, 'PRIVATE-QQ-B')
    await s.denied('qq_read_messages', { cursor: qq1.coverage.next_cursor })
    const update = await s.inventory()
    assert.ok(update.reload.generation > current.reload.generation)
    assert.equal((await s.ok('inspect_schema', { source_id: 'wx' })).data.revision, originalRevision)

    const oldPage = await s.page(original)
    const wxNext = { ...wx, path: 'private-fixture-wx-b.db' }
    wechat(join(root, wxNext.path), 'PRIVATE-WX-B')
    // Some Windows filesystems disallow renaming an open snapshot. Publish a versioned filename there.
    if (process.platform === 'win32') publish(manifest, [wxNext, renamed])
    else renameSync(join(root, wxNext.path), join(root, wx.path))
    assert.equal((await s.page(original)).data.messages[0].text, 'PRIVATE-WX-B 1')
    await s.denied('read_messages', { cursor: oldPage.coverage.next_cursor })
    await s.denied('inspect_schema', { source_id: 'wx', revision: originalRevision })

    const wxOther = { ...wx, account: 'bravo', path: 'private-fixture-wx-c.db' }
    const qqOther = { ...chat, path: 'private-fixture-qq-b.db' }
    wechat(join(root, wxOther.path), 'PRIVATE-WX-C')
    qq(join(root, qqOther.path), 'b')
    publish(manifest, [wxOther, qqOther])
    const other = await s.wxChat()
    assert.notEqual(other, original)
    assert.equal((await s.page(other)).data.messages[0].text, 'PRIVATE-WX-C 1')
    await s.denied('read_messages', { chat_ids: [original], range })
    assert.equal((await s.qqPage()).data.messages[0].text, 'b1')
    publish(manifest, [qqOther])
    await s.denied('read_messages', { chat_ids: [other], range })
    await s.denied('inspect_schema', { source_id: 'wx' })
    assert.deepEqual((await s.inventory()).sources.map(item => item.id), ['qq'])
    await s.denied('refresh_sources', { manifest: manifest })
  } finally { try { await s?.close() } finally { rmSync(root, { recursive: true, force: true }) } }
})

test('invalid and deleted manifests revoke reads; repaired grants and local notes work without reconnecting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hot-repair-'))
  const manifest = join(root, 'private-fixture-config.json')
  const wx = { id: 'wx', platform: 'wechat', account: 'alpha', path: 'private-fixture-source.db' }
  let s
  try {
    wechat(join(root, wx.path), 'PRIVATE-WX-D')
    publish(manifest, 'malformed PRIVATE-WX-SECRET')
    s = await start(root, manifest)
    assert.equal((await s.inventory()).reload.state, 'blocked')
    publish(manifest, [wx])
    const wxPage = await s.page(await s.wxChat())
    assert.equal(wxPage.data.messages[0].text, 'PRIVATE-WX-D 1')
    const schema = (await s.ok('inspect_schema', { source_id: 'wx' })).data
    const { copy_id } = (await s.ok('write_copy_export', { source_id:'wx', table, column:'message_content', rowids:['1'] })).data
    const edits = [{ rowid: '1', text: 'edited local copy' }]
    const { plan_id } = (await s.ok('write_copy_preview', { copy_id, edits })).data
    for (const broken of ['{ PRIVATE-WX-SECRET', null]) {
      if (broken === null) rmSync(manifest)
      else publish(manifest, broken)
      await s.denied('inspect_schema', { source_id: 'wx' })
      const state = await s.inventory()
      assert.deepEqual(state.sources, [])
      assert.equal(state.reload.state, 'blocked')
      await s.denied('write_copy_export', { source_id: 'wx', table, column: 'message_content', rowids: ['1'] })
      await s.denied('read_messages', { cursor: wxPage.coverage.next_cursor })
      await s.ok('write_note_set', { record_id: 'local', note: 'PRIVATE-NOTE', tags: ['fixture'] })
      assert.equal((await s.ok('write_note_list', { tag: 'fixture' })).data.notes[0].note, 'PRIVATE-NOTE')
      publish(manifest, [wx])
      assert.equal((await s.inventory()).reload.state, 'ready')
      assert.equal((await s.page(await s.wxChat())).data.messages[0].text, 'PRIVATE-WX-D 1')
      await s.denied('inspect_schema', { source_id: 'wx', revision: schema.revision })
    }
    await s.ok('write_copy_apply', { copy_id, plan_id })
    assert.equal((await s.ok('write_copy_read', { copy_id })).data.rows[0].text, 'edited local copy')
  } finally { try { await s?.close() } finally { rmSync(root, { recursive: true, force: true }) } }
})

test('a manifest swap at export progress preserves one revision and a concurrent read sees the new snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hot-export-'))
  const manifest = join(root, 'private-fixture-config.json')
  const before = { id: 'wx', account: 'alpha', platform: 'wechat', path: 'private-fixture-before.db' }
  const after = { ...before, path: 'private-fixture-after.db' }
  let s
  try {
    const count = 2500
    wechat(join(root, before.path), 'PRIVATE-WX-BEFORE', count)
    wechat(join(root, after.path), 'PRIVATE-WX-AFTER')
    publish(manifest, [before])
    s = await start(root, manifest)
    const chat = await s.wxChat()
    const published = Promise.withResolvers()
    let firstProgress = 0
    const exporting = s.call('export_messages', { chat_ids: [chat], range, direction: 'asc' }, {
      onprogress: ({ progress }) => {
        if (firstProgress || !progress) return
        firstProgress = progress
        try { publish(manifest, [after]); published.resolve() } catch (error) { published.reject(error) }
      },
    })
    await Promise.race([published.promise, exporting])
    assert.ok(firstProgress > 0 && firstProgress < count, 'the manifest was replaced after an intermediate export batch')
    const [reply, latest] = await Promise.all([exporting, s.page(chat)])
    assert.equal(latest.data.messages[0].text, 'PRIVATE-WX-AFTER 1')
    const exports = join(root, 'state', 'exports')
    const directories = readdirSync(exports)
    assert.equal(directories.length, 1)
    const target = join(exports, directories[0])
    const report = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'))
    const lines = readFileSync(join(target, 'messages.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    assert.equal(lines.length, report.message_count)
    assert.equal(report.status === 'complete', reply.structuredContent.success)
    if (report.status === 'complete') assert.equal(lines.length, count)
    else assert.ok(['cancelled', 'failed'].includes(report.status))
    assert.deepEqual(lines.map(m => m.text), Array.from({ length: lines.length }, (_, i) => 'PRIVATE-WX-BEFORE ' + (i + 1)))
  } finally { try { await s?.close() } finally { rmSync(root, { recursive: true, force: true }) } }
})
