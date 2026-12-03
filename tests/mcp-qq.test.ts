import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Catalog } from '../mcp/prepared/catalog'
import { decodeQQBody } from '../mcp/prepared/qq'
import { QQTools, QQ_TOOL_DEFINITIONS } from '../mcp/qq'

function varint(n: number) {
  const bytes = []
  while (n > 127) { bytes.push((n % 128) + 128); n = Math.floor(n / 128) }
  return Buffer.from([...bytes, n])
}
function field(tag: number, value: number | Uint8Array) {
  return typeof value === 'number'
    ? Buffer.concat([varint(tag * 8), varint(value)])
    : Buffer.concat([varint(tag * 8 + 2), varint(value.length), value])
}
const body = (value: string) => field(40800, Buffer.concat([field(45002, 1), field(45101, Buffer.from(value))]))
const unknown = field(40800, field(45002, 2))
const range = { start: '1970-01-01T00:00:00Z', end: '1970-01-02T00:00:00Z' }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qq-prepared-test-'))
  const path = join(dir, 'messages.db'), groups = join(dir, 'groups.db'), manifest = join(dir, 'manifest.json')
  const db = new DatabaseSync(path)
  for (const name of ['c2c_msg_table', 'group_msg_table']) {
    db.exec(`CREATE TABLE ${name} ("40001" INTEGER PRIMARY KEY, "40030" INTEGER, "40033" INTEGER, "40050" INTEGER,
      "40013" INTEGER, "40800" BLOB, "40093" TEXT, "40020" TEXT, "40021" TEXT)`)
  }
  const privateRow = db.prepare('INSERT INTO c2c_msg_table VALUES (?,456,456,1000,0,?,NULL,NULL,NULL)')
  privateRow.run(1, body('synthetic one'))
  privateRow.run(2, body('synthetic two'))
  privateRow.run(9007199254740993n, body("literal ' OR 1=1 --"))
  db.prepare("INSERT INTO group_msg_table VALUES (1,789,0,990,1,?,'Synthetic Sender','u_sender',NULL)").run(Buffer.concat([body('Straße 你好'), unknown]))
  db.prepare("INSERT INTO group_msg_table VALUES (2,0,0,995,0,?,NULL,'u_sender','u_peer')").run(unknown)
  db.prepare('INSERT INTO group_msg_table VALUES (3,0,0,996,0,?,NULL,NULL,NULL)').run(body('unidentified'))
  db.close()
  const groupDB = new DatabaseSync(groups)
  groupDB.exec(`CREATE TABLE group_list ("60001" INTEGER, "60007" TEXT, "60026" TEXT, member_count INTEGER, owner_uin TEXT, created_at INTEGER);
    INSERT INTO group_list VALUES (789,'Fallback group','Synthetic Group',10,'987',100)`)
  groupDB.close()
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: [
    { id: 'messages', platform: 'qq', account: '123', path, chat_names: { 'qq:123:private:456': 'Synthetic Override' } },
    { id: 'groups', platform: 'qq', account: '123', path: groups },
  ] }))
  const catalog = new Catalog(manifest)
  const tools = new QQTools(catalog, 'UTC')
  const call = async (name: string, args = {}, signal?: AbortSignal) => (await tools.call(name, args, signal)).structuredContent as any
  return { path, groups, manifest, dir, call, catalog, close: () => { tools.close(); catalog.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('QQ exposes the four original read tools and decodes only known protobuf elements', () => {
  assert.deepEqual(QQ_TOOL_DEFINITIONS.map(d => d.name), ['qq_get_status', 'qq_find_chats', 'qq_read_messages', 'qq_search_messages'])
  assert.ok(QQ_TOOL_DEFINITIONS.every(d => d.annotations.readOnlyHint && d.outputSchema.type === 'object'))
  assert.equal(decodeQQBody(body('你好🙂\nexact')).text, '你好🙂\nexact')
  assert.deepEqual(decodeQQBody(Buffer.concat([body('hello'), unknown])), {
    text: 'hello', type: 'other', unresolved_elements: 1, parse_status: 'partial',
  })
  assert.equal(decodeQQBody(Buffer.from([0x80])).parse_status, 'invalid')
  assert.equal(decodeQQBody(field(1, Buffer.from('not a message'))).text, '')
  assert.equal(decodeQQBody(field(40800, Buffer.concat([field(45002, 1), field(45101, Buffer.from([255]))]))).parse_status, 'invalid')
})

test('QQ prepared queries retain metadata, aliases, filters, unresolved counts and stable cursor IDs', async () => {
  const f = fixture()
  try {
    const status = await f.call('qq_get_status')
    assert.equal(status.success, true)
    assert.equal(status.freshness.mode, 'snapshot')
    assert.equal(status.data.capabilities.live, false)
    const groups = await f.call('qq_find_chats', { query: 'synthetic group', owner: '987', sort: 'created_at' })
    assert.equal(groups.data.chats[0].id, 'qq:123:group:789')
    assert.equal(groups.data.chats[0].member_count, 10)
    assert.equal(groups.data.chats[0].created_at, '1970-01-01T00:01:40.000Z')
    assert.equal(groups.data.unidentified_messages, 1)
    assert.equal((await f.call('qq_find_chats', { kind: 'private', query: 'Override' })).data.chats.length, 1)
    assert.equal((await f.call('qq_find_chats', { creator: '987' })).error.code, 'QQ_OPTION_UNSUPPORTED')

    const args = { range, chat_ids: ['qq:123:private:456'], limit: 1 }
    const first = await f.call('qq_read_messages', args)
    assert.equal(first.data.messages[0].text, 'synthetic one')
    const cursor = first.coverage.next_cursor
    const second = await f.call('qq_read_messages', { cursor })
    const replay = await f.call('qq_read_messages', { cursor })
    assert.deepEqual(replay.data, second.data)
    assert.equal(replay.coverage.next_cursor, second.coverage.next_cursor)
    const third = await f.call('qq_read_messages', { cursor: second.coverage.next_cursor })
    assert.equal(third.data.messages[0].id, 'qq:123:private:456:9007199254740993')
    assert.equal(third.coverage.has_more, false)
    assert.equal((await f.call('qq_read_messages', { ...args, direction: 'desc' })).data.messages[0].id, third.data.messages[0].id)
    assert.equal((await f.call('qq_search_messages', { cursor })).error.code, 'CURSOR_INVALID')
    assert.equal((await f.call('qq_read_messages', { cursor, limit: 1 })).error.code, 'INVALID_ARGUMENT')
    assert.equal((await f.call('qq_read_messages', { ...args, format: 'compact' })).error.code, 'QQ_OPTION_UNSUPPORTED')
    assert.equal((await f.call('qq_read_messages', { ...args, chat_ids: ['qq:999:private:456'] })).error.code, 'INVALID_CHAT_ID')

    const search = await f.call('qq_search_messages', { range, query: { terms: ['STRASSE', '你好'], operator: 'all' } })
    assert.equal(search.data.hits.length, 1)
    assert.equal(search.data.hits[0].sender_id, 'qq:123:person:u_sender')
    assert.deepEqual(search.data.hits[0].matched_terms, ['STRASSE', '你好'])
    assert.equal(search.coverage.unresolved_content.elements, 2)
    assert.equal(search.data.unidentified_messages, 1)
    const literal = await f.call('qq_search_messages', { range, query: { terms: ["' OR 1=1 --"] } })
    assert.deepEqual(literal.data.hits.map((h: any) => h.message_id), [third.data.messages[0].id])
    const partial = await f.call('qq_read_messages', { range, chat_ids: ['qq:123:group:u_peer'] })
    assert.equal(partial.data.messages[0].text_complete, false)
    assert.equal((await f.call('qq_read_messages', args, AbortSignal.abort())).error.code, 'CANCELLED')

    const db = new DatabaseSync(f.path)
    db.exec('UPDATE c2c_msg_table SET "40050"=1001')
    db.close()
    assert.equal((await f.call('qq_read_messages', { cursor })).error.code, 'CURSOR_STALE')
    assert.equal((await f.call('qq_read_messages', args)).data.messages[0].sent_at, '1970-01-01T00:16:41.000Z')
  } finally { f.close() }
})

test('QQ reports unknown/corrupt prepared schemas without disclosing paths or content', async () => {
  const f = fixture()
  try {
    const db = new DatabaseSync(f.path)
    db.exec('DROP TABLE group_msg_table; ALTER TABLE c2c_msg_table DROP COLUMN "40050"')
    db.close()
    const unsupported = await f.call('qq_get_status')
    assert.equal(unsupported.error.code, 'QQ_SCHEMA_UNSUPPORTED')
    writeFileSync(f.path, 'synthetic-private-sentinel')
    const corrupt = await f.call('qq_get_status')
    assert.equal(corrupt.success, false)
    assert.ok(!JSON.stringify(corrupt).includes(f.dir))
    assert.ok(!JSON.stringify(corrupt).includes('synthetic-private-sentinel'))
  } finally { f.close() }
})

test('production MCP stdio serves all QQ tools with PATH isolated from scripting runtimes', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const f = fixture()
  const client = new Client({ name: 'qq-synthetic', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [join(process.cwd(), 'build/mcp/server.cjs'), '--manifest', f.manifest, '--state-dir', join(f.dir, 'state')],
    env: { PATH: f.dir }, stderr: 'pipe' })
  const call = async (name: string, args = {}) => (await client.callTool({ name, arguments: args })).structuredContent as any
  try {
    await client.connect(transport)
    const list = await client.listTools()
    assert.ok(QQ_TOOL_DEFINITIONS.every(d => list.tools.some(t => t.name === d.name)))
    assert.equal((await call('qq_get_status')).data.state, 'ready')
    const chats = await call('qq_find_chats', { kind: 'private' })
    const ids = chats.data.chats.map((c: any) => c.id)
    assert.deepEqual(ids, ['qq:123:private:456'])
    assert.equal((await call('qq_read_messages', { chat_ids: ids, range, limit: 1 })).data.messages[0].text, 'synthetic one')
    assert.equal((await call('qq_search_messages', { range, query: { terms: ['two'] } })).data.hits[0].message_id, ids[0] + ':2')
  } finally { await client.close(); f.close() }
})

test('QQ keeps text available and reports coverage when an optional profile source becomes unreadable', async () => {
  const f = fixture()
  try {
    writeFileSync(f.groups, 'broken synthetic fixture')
    const response = await f.call('qq_find_chats')
    assert.equal(response.success, true)
    assert.ok(response.data.chats.some((r: any) => r.id === 'qq:123:group:789'))
    assert.equal(response.warnings.filter((w: any) => w.code === 'QQ_PARTIAL_SOURCES').length, 1)
    assert.equal(response.coverage.omissions[0].count, 1)
  } finally { f.close() }
})

test('QQ reads physical SQLite metadata even when a source contains same-named catalog objects', async () => {
  const f = fixture()
  try {
    const db = new DatabaseSync(f.path)
    db.exec(`CREATE TABLE pragma_table_list(label TEXT);
      CREATE TABLE pragma_table_info(label TEXT);
      ALTER TABLE group_msg_table RENAME TO archived_group;
      CREATE VIEW group_msg_table AS SELECT * FROM archived_group`)
    db.close()
    const status = await f.call('qq_get_status')
    assert.equal(status.success, true)
    assert.deepEqual(status.data.tables, ['c2c_msg_table'])
    const found = await f.call('qq_find_chats')
    assert.deepEqual(found.data.chats.map((chat: any) => chat.id), ['qq:123:private:456'])
  } finally { f.close() }
})

test('retired QQ pages release capacity immediately after updating the manifest', async t => {
  const f = fixture()
  t.after(f.close)
  const args = { range, chat_ids: ['qq:123:private:456'], limit: 1 }
  let old = ''
  for (let i = 0; i < 256; i++) {
    const read = await f.call('qq_read_messages', args)
    assert.equal(read.success, true)
    old = read.coverage.next_cursor
  }
  assert.equal((await f.call('qq_read_messages', args)).error.code, 'QQ_CURSOR_LIMIT')
  writeFileSync(f.manifest, JSON.stringify({ version: 1, sources: [
    { id: 'messages', platform: 'qq', account: '123', path: f.path },
  ] }))
  f.catalog.refreshManifest(true)
  assert.equal((await f.call('qq_read_messages', args)).success, true)
  assert.equal((await f.call('qq_read_messages', { cursor: old })).error.code, 'CURSOR_STALE')
})
