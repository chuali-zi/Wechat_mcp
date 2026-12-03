import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const legacy = [
  'get_status', 'get_group_members', 'find_chats', 'get_chat_overview', 'read_messages', 'search_messages',
  'get_message_context', 'get_attachment', 'list_attachments', 'get_media', 'export_messages',
  'read_conversation', 'export_conversation', 'get_conversation_context',
  'qq_get_status', 'qq_find_chats', 'qq_read_messages', 'qq_search_messages'
]
const writes = ['write_note_set', 'write_note_list', 'write_copy_export', 'write_copy_read', 'write_copy_preview', 'write_copy_apply', 'write_copy_rollback']
const server = fileURLToPath(new URL('../build/mcp/server.cjs', import.meta.url))
const range = { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' }
const owner = 'fixture-self', peer = 'fixture-peer'
const wxTable = 'Msg_' + createHash('md5').update(peer).digest('hex')
const bodies = ['original fixture alpha', 'target fixture 你好🙂', 'target fixture gamma']

function create(path, populate) {
  const db = new DatabaseSync(path)
  try { populate(db) } finally { db.close() }
}

function fixture(dir) {
  const sourceDir = join(dir, 'paths-must-remain-private')
  mkdirSync(sourceDir)
  const sources = []
  function add(id, filename, platform, account, populate) {
    const path = join(sourceDir, filename)
    if (populate) create(path, populate)
    else writeFileSync(path, Buffer.alloc(1024, 0x40))
    sources.push({ id, path, platform, account })
    return path
  }
  const wechatFile = add('wx', 'private-source-name.db', 'wechat', owner, db => {
    db.exec(`CREATE TABLE Name2Id(user_name TEXT);
      CREATE TABLE ${wxTable}(local_id INTEGER, server_id INTEGER, sort_seq INTEGER, local_type INTEGER,
        create_time INTEGER, real_sender_id INTEGER, message_content TEXT);
      CREATE INDEX chat_time ON ${wxTable}(create_time,sort_seq,local_id)`)
    db.prepare('INSERT INTO Name2Id VALUES(?)').run(owner)
    const insert = db.prepare('INSERT INTO ' + wxTable + ' VALUES(?, ?, ?, 1, ?, 1, ?)')
    bodies.forEach((body, i) => insert.run(i + 1, String(100 + i), i + 1, 1700000000 + i, body))
  })
  add('contacts', 'contacts-and-rooms.db', 'wechat', owner, db => {
    db.exec(`CREATE TABLE contact(username TEXT PRIMARY KEY, nick_name TEXT, local_type INTEGER);
      CREATE TABLE chat_room(id INTEGER PRIMARY KEY, username TEXT, ext_buffer BLOB);
      CREATE TABLE chatroom_member(room_id INTEGER, member_id INTEGER);
      CREATE TABLE name2id(username TEXT PRIMARY KEY);`)
    db.prepare('INSERT INTO contact VALUES(?,?,1)').run(peer, 'Example conversation')
    db.prepare('INSERT INTO contact VALUES(?,?,2)').run('group@chatroom', 'Fixture room')
    db.prepare('INSERT INTO chat_room VALUES(1,?,NULL)').run('group@chatroom')
    db.prepare('INSERT INTO name2id(rowid,username) VALUES(2,?)').run(peer)
    db.exec('INSERT INTO chatroom_member VALUES(1,2)')
  })
  add('sessions', 'sessions.db', 'wechat', owner, db => {
    db.exec('CREATE TABLE SessionTable(username TEXT PRIMARY KEY, last_timestamp INTEGER)')
    db.prepare('INSERT INTO SessionTable VALUES(?,?)').run(peer, 1700000002)
  })
  add('qq', 'prepared-qq.db', 'qq', '12000', db => {
    db.exec('CREATE TABLE c2c_msg_table("40001" INTEGER PRIMARY KEY,"40030" INTEGER,"40033" INTEGER,"40050" INTEGER,"40013" INTEGER,"40800" BLOB)')
    // Single text element (40800, kind 45002 = 1, text 45101 = "ok").
    db.prepare('INSERT INTO c2c_msg_table VALUES(1,456,456,1700000001,0,?)').run(Buffer.from('82f6130ad0fc1501ea8216026f6b', 'hex'))
  })
  add('future', 'future.db', 'wechat', owner, db => {
    db.exec("PRAGMA user_version=678; CREATE TABLE Future(payload TEXT); INSERT INTO Future VALUES('unused private fixture')")
  })
  add('broken', 'damaged.db', 'wechat', owner)
  const manifest = join(sourceDir, 'sources.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources }))
  return { manifest, wechatFile, root: dir, exports: join(dir, 'exports'), state: join(dir, 'state') }
}

async function start(f, logs) {
  const args = [server, '--manifest', f.manifest, '--account', owner, '--state-dir', f.state, '--export-dir', f.exports, '--timezone', 'UTC']
  // Absolute Node binary, synthetic home and an empty PATH directory, including on Windows.
  const empty = join(f.root, 'empty-bin')
  mkdirSync(empty, { recursive: true })
  const transport = new StdioClientTransport({ command: process.execPath, cwd: empty, args, stderr: 'pipe',
    env: { PATH: empty, Path: empty, HOME: empty, APPDATA: empty, LOCALAPPDATA: empty, USERPROFILE: empty,
      WECHAT_MCP_MANIFEST: f.manifest } })
  transport.stderr.on('data', chunk => logs.push(chunk.toString()))
  const client = new Client({ name: 'prepared-stdio-test', version: '2.0.0' })
  try { await client.connect(transport, { timeout: 10000 }) } catch (error) { await transport.close(); throw error }
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 10000 })
    const data = result.structuredContent
    assert.equal(data?.success, true, name + ' returned ' + (data?.error?.code || 'no structured result'))
    assert.ok(!result.isError)
    return data
  }
  return { client, call }
}
function jsonl(path) {
  return readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
}
function assertRedacted(text, root) {
  for (const value of [root, 'paths-must-remain-private', 'private-source-name.db', ...bodies, 'unused private fixture']) {
    assert.ok(!text.includes(value), 'diagnostics contain a private fixture marker')
  }
}

test('built stdio server reads mixed prepared sources, exports and restores references, edits only its isolated copy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stdio-snapshot-'))
  const logs = []
  let instance
  try {
    const f = fixture(root)
    const original = createHash('sha256').update(readFileSync(f.wechatFile)).digest('hex')
    instance = await start(f, logs)
    const { client, call } = instance
    const { tools } = await client.listTools()
    const names = new Set(tools.map(t => t.name))
    for (const name of [...legacy, ...writes, 'list_sources', 'inspect_schema', 'read_table_rows', 'get_chat_statistics']) assert.ok(names.has(name), name)

    const inventory = await call('list_sources')
    assertRedacted(JSON.stringify(inventory), root)
    const states = Object.fromEntries(inventory.data.sources.map(s => [s.id, s.status]))
    assert.deepEqual(states, { wx: 'recognized', contacts: 'recognized', sessions: 'recognized', qq: 'recognized', future: 'unknown_schema', broken: 'unavailable' })
    const schema = (await call('inspect_schema', { source_id: 'wx' })).data
    const filteredSchema = (await call('inspect_schema', { source_id: 'wx', table_prefix: 'Msg_', limit: 1, revision: schema.revision })).data
    assert.deepEqual(filteredSchema.tables.map(t => t.name), [wxTable])
    const table = schema.tables.find(t => t.name === wxTable)
    assert.ok(table.columns.some(c => c.name === 'message_content'))
    assert.ok(table.indexes.some(i => i.name === 'chat_time'))
    assertRedacted(JSON.stringify(schema), root)
    assert.equal((await call('inspect_schema', { source_id: 'future' })).data.userVersion, 678)
    const error = await client.callTool({ name: 'inspect_schema', arguments: { source_id: 'broken' } })
    assert.ok(error.isError)
    assert.equal(error.structuredContent.error.code, 'SOURCE_INVALID')
    assertRedacted(JSON.stringify(error), root)

    assert.equal((await call('get_status')).data.state, 'degraded')
    const room = (await call('find_chats', { query: 'Fixture room', kind: 'group' })).data.chats[0]
    const roster = (await call('get_group_members', { chat_id: room.id })).data
    assert.equal(roster.members.length, 1)
    assert.equal(roster.members[0].nickname, 'Example conversation')
    const found = await call('find_chats', { query: 'Example conversation' })
    assert.equal(found.data.chats.length, 1)
    assert.ok(found.warnings.some(w => w.code === 'PARTIAL_SOURCES'))
    const chat_ids = [found.data.chats[0].id]
    const first = await call('read_messages', { chat_ids, range, direction: 'asc', format: 'normalized', limit: 1 })
    const second = await call('read_messages', { cursor: first.coverage.next_cursor })
    const third = await call('read_messages', { cursor: second.coverage.next_cursor })
    assert.deepEqual([first, second, third].map(page => page.data.messages[0].text), bodies)
    assert.equal(third.coverage.has_more, false)
    const stats = (await call('get_chat_statistics', { chat_ids, range })).data
    assert.equal(stats.totals.total_messages, 3)
    const rawPage = (await call('read_table_rows', { source_id: 'wx', table: wxTable, columns: ['message_content'], limit: 2 })).data
    assert.equal(rawPage.has_more, true)
    assert.deepEqual(rawPage.rows.map(row => row.values[0]), bodies.slice(0, 2))
    const overview = (await call('get_chat_overview', { chat_ids, range })).data.chats[0]
    assert.equal(overview.total, 3)
    assert.equal(overview.type_counts.text, 3)
    const reading = (await call('read_conversation', { chat_ids, range })).data
    assert.deepEqual(reading.messages.map(m => m.text), bodies)
    assert.equal((await call('list_attachments', { chat_id: chat_ids[0], range })).coverage.returned_count, 0)
    const hits = await call('search_messages', { chat_ids, range, query: { terms: ['target fixture'] }, limit: 1 })
    const more = await call('search_messages', { cursor: hits.coverage.next_cursor })
    const ids = [hits, more].map(page => page.data.hits[0].message_id)
    assert.deepEqual(ids.sort(), [second, third].map(page => page.data.messages[0].id).sort())
    const context = await call('get_message_context', { message_ids: [second.data.messages[0].id], before: 1, after: 1 })
    assert.deepEqual(context.data.messages.map(m => m.text), bodies)
    const qq = await call('qq_read_messages', { chat_ids: ['qq:12000:private:456'], range })
    assert.equal(qq.data.messages[0].text, 'ok')

    const rawExport = (await call('export_messages', { chat_ids, range })).data
    assert.deepEqual(jsonl(rawExport.files.jsonl.path).map(m => m.text), bodies)
    const exported = await call('export_conversation', { chat_ids, range, mode: 'analysis' })
    const files = exported.data.files
    assert.deepEqual(jsonl(files.jsonl.path).map(m => m.text), bodies)
    assert.equal(JSON.parse(readFileSync(files.manifest.path, 'utf8')).status, 'complete')
    const refs = jsonl(files.references.path)
    assert.equal(refs.length, 3)

    const { copy_id } = (await call('write_copy_export', { source_id: 'wx', table: wxTable, column: 'message_content', rowids: ['2'] })).data
    const preview = await call('write_copy_preview', { copy_id, edits: [{ rowid: '2', text: 'edited copy' }] })
    const readCopy = async () => (await call('write_copy_read', { copy_id })).data.rows[0].text
    assert.equal(await readCopy(), bodies[1])
    const applied = await call('write_copy_apply', { copy_id, plan_id: preview.data.plan_id })
    assert.equal(await readCopy(), 'edited copy')
    await call('write_copy_rollback', { copy_id, backup_id: applied.data.backup_id })
    assert.equal(await readCopy(), bodies[1])

    await client.close()
    instance = await start(f, logs)
    const restored = await instance.call('get_conversation_context', { message_refs: [refs[1].ref],
      references_file: files.references.path, before: 0, after: 0, include_source_ids: true })
    assert.equal(restored.data.messages[0].text, bodies[1])
    assert.equal(restored.data.source_ids[refs[1].ref], second.data.messages[0].id)
    assert.equal(createHash('sha256').update(readFileSync(f.wechatFile)).digest('hex'), original)
  } finally {
    try { await instance?.client.close() } finally { rmSync(root, { recursive: true, force: true }) }
  }
  assertRedacted(logs.join(''), root)
})
