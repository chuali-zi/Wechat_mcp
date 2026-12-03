import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { Catalog } from '../mcp/prepared/catalog'
import { WechatReader } from '../mcp/prepared/wechat'
import { groupNicknames } from '../mcp/prepared/group-nicknames'
import { mapRowsToMessagesLite } from '../shared/chat/decode'

const room = 'demo@chatroom', table = 'Msg_' + createHash('md5').update(room).digest('hex')
const big = 9007199254740993n
const body = 'AbCdEf0123456789AbCdEf0123456789'
const user = 'synthetic-self'
function fixture(t: TestContext, conflict = false) {
  const root = mkdtempSync(join(tmpdir(), 'wechat-prepared-'))
  const sources: Array<{ id: string; path: string; platform: string }> = []
  function add(id: string, populate?: (db: DatabaseSync) => void) {
    const path = id + '.db'
    if (populate) {
      const db = new DatabaseSync(join(root, path))
      try { populate(db) } finally { db.close() }
    } else writeFileSync(join(root, path), Buffer.alloc(200, 87))
    sources.push({ id, path, platform: 'wechat' })
  }
  add('contacts', db => {
    db.exec(`CREATE TABLE contact(username TEXT PRIMARY KEY, remark TEXT);
      CREATE TABLE stranger(username TEXT PRIMARY KEY, nick_name TEXT);
      CREATE TABLE chat_room(id INTEGER, username TEXT, ext_buffer BLOB, room_owner TEXT);
      CREATE TABLE chatroom_member(room_id INTEGER, member_id INTEGER);
      CREATE TABLE name2id(username TEXT);
      CREATE TABLE SessionTable(username TEXT, last_timestamp INTEGER);
      INSERT INTO contact VALUES('demo@chatroom','room'),('synthetic-self','self');
      INSERT INTO name2id VALUES('a'),('b'),('c');
      INSERT INTO stranger VALUES('a','stranger a');
      INSERT INTO chatroom_member VALUES(9,1),(9,2),(9,3);
      INSERT INTO chat_room VALUES(9,'demo@chatroom',X'0a060a01611201780a030a0162','b');
      INSERT INTO SessionTable VALUES('demo@chatroom',1700000004);`)
  })
  for (const id of ['a', 'b']) add(id, db => {
    db.exec(`CREATE TABLE Name2Id(user_name TEXT); CREATE TABLE ${table} (local_id INTEGER PRIMARY KEY, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content BLOB, WCDB_CT_message_content INTEGER);
      CREATE INDEX message_order ON ${table}(create_time,sort_seq,local_id);`)
    db.prepare('INSERT INTO Name2Id(rowid,user_name) VALUES(1,?)').run(user)
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?,1,?,?,?)')
    insert.run(1, big, 1, 10, 1700000001, id === 'b' && conflict ? 'changed' : body, 0)
    if (id === 'a') {
      insert.run(2, 0, 1, 11, 1700000002, zstdCompressSync('  你好🙂\n'), 4)
      insert.run(3, 3, 10000, 13, 1700000004, '你创建了群聊', 0)
    } else insert.run(2, 0, 1, 11, 1700000002, 'page tie', 0)
  })
  add('future', db => db.exec('PRAGMA user_version=2147483647; CREATE TABLE future_layout(code INT)'))
  add('damaged')
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources }))
  const catalog = new Catalog(manifest), reader = new WechatReader(catalog, user)
  t.after(() => { reader.close(); catalog.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, reader, call: reader.call.bind(reader) }
}

test('message scan merges shards, deduplicates only reliable IDs, preserves exact original text and 64-bit IDs', t => {
  const { call, reader } = fixture(t)
  assert.deepEqual(reader.status(), { usable: true, partial: true, unavailable: 2, messageShards: 2, hasContacts: true, hasSessions: true })
  const args = { sessionId: room, batchSize: 2, ascending: true, beginTimestamp: 0, endTimestamp: 0 }
  const { cursor } = call('openMessageCursor', args)
  const first = call('fetchMessageBatch', { cursor }), last = call('fetchMessageBatch', { cursor })
  assert.equal(first.hasMore, true)
  assert.equal(last.hasMore, false)
  assert.deepEqual([...first.rows, ...last.rows].map(row => row.server_id), [String(big), '0', '0', '3'])
  assert.deepEqual(first.rows.map(row => mapRowsToMessagesLite([row], user)[0].content), [body, '  你好🙂\n'])
  const local = { relativeDb: 'b', localId: '2', createTime: 1700000002, table }
  assert.equal(call('getMessageByLocator', { sessionId: room, locator: local }).message.message_content, 'page tie')
  assert.throws(() => call('getMessageByLocator', { sessionId: room, locator: { ...local, table: 'contact' } }), { code: 'INVALID_LOCATOR' })
  assert.equal(call('getMessageByLocator', { sessionId: room, locator: { serverId: String(big) } }).message.sender_username, user)
  const after = call('openMessageCursorAround', { sessionId: room, anchorLocator: local, direction: 'desc' }).cursor
  assert.deepEqual(call('fetchMessageBatch', { cursor: after }).rows.map(row => row._relative_db), ['a', 'b'])
  const bounded = call('openMessageCursor', { ...args, beginTimestamp: 1700000002, endTimestamp: 1700000002 }).cursor
  assert.deepEqual(call('fetchMessageBatch', { cursor: bounded }).rows.map(row => row._relative_db), ['a', 'b'])
  assert.equal(call('getChatCreationEvidence', { chatroomIds: [room] }).entries[room].createdAt, 1700000004)
})
test('catalog revisions invalidate open read cursors and metadata caches', t => {
  const { root, call } = fixture(t)
  const { cursor } = call('openMessageCursor', { sessionId: room, batchSize: 1, ascending: true })
  assert.equal(call('fetchMessageBatch', { cursor }).hasMore, true)
  utimesSync(join(root, 'a.db'), new Date('2020-01-01'), new Date('2020-01-01'))
  assert.throws(() => call('fetchMessageBatch', { cursor }), { code: 'CURSOR_STALE' })
})
test('attachment cursor decodes packed pictures, stickers and app records without decoding unrelated text bodies', t => {
  const { root, call } = fixture(t)
  const db = new DatabaseSync(join(root, 'a.db'))
  try {
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?, ?,1,1700000006,?,?)')
    insert.run(20, 20, 1, 20, Buffer.from([0xff, 0xff]), 77)
    insert.run(21, 21, (5n << 32n) + 3n, 21, '<img/>', 0)
    insert.run(22, 22, 47, 22, '<emoji/>', 0)
    insert.run(23, 23, (6n << 32n) + 49n, 23, '<appmsg><type>6</type></appmsg>', 0)
  } finally { db.close() }
  const select = (kind: string) => {
    const { cursor } = call('openMessageCursor', { sessionId: room, attachmentKind: kind, ascending: true, batchSize: 20 })
    return call('fetchMessageBatch', { cursor }).rows.map((r: any) => r.server_id)
  }
  assert.deepEqual(select('image'), ['21', '22'])
  assert.deepEqual(select('file'), ['23'])
  assert.deepEqual(select('all'), ['21', '22', '23'])
})
test('cross-shard conflicting copies surface a typed error', t => {
  const { call } = fixture(t, true)
  const { cursor } = call('openMessageCursor', { sessionId: room, batchSize: 5, ascending: true })
  assert.throws(() => call('fetchMessageBatch', { cursor }), { code: 'MESSAGE_CONFLICT' })
  assert.throws(() => call('getMessageByLocator', { sessionId: room, locator: { serverId: String(big) } }), { code: 'MESSAGE_CONFLICT' })
})
test('contact, session, group metadata, roster and incomplete nickname states come from prepared tables', t => {
  const { call } = fixture(t)
  assert.equal(call('getContactsCompact', { usernames: [room] }).contacts[0].local_type, 2)
  assert.equal(call('getDisplayNames', { usernames: [user] }).map[user], 'self')
  assert.equal(call('getSessions').sessions[0].username, room)
  assert.equal(call('getChatRooms').rows[0].member_count, 3)
  assert.equal(call('getGroupMemberCapabilities').complete_group_members, true)
  const members = call('getGroupMembers', { chatroomId: room }).members
  assert.deepEqual(members.map((m: any) => m.groupNicknameState), ['set', 'not_set', 'unknown'])
  assert.equal(members[0].nickname, 'stranger a')
  // Field 2 uses the wrong protobuf wire format. The whole decode is uncertain.
  assert.equal(groupNicknames(Buffer.from('0a050a01611000', 'hex')).size, 0)
})

test('message-only discovery matches known names to hashed tables and reports unmatched chats throughout find/search pagination', async t => {
  const { McpRuntime } = await import('../mcp/runtime')
  const { findChats, searchMessages } = await import('../mcp/query')
  const root = mkdtempSync(join(tmpdir(), 'wechat-discovery-'))
  const db = new DatabaseSync(join(root, 'prepared.db'))
  try {
    db.exec('CREATE TABLE Name2Id(user_name TEXT);')
    db.prepare('INSERT INTO Name2Id VALUES(?)').run('synthetic-self')
    for (const peer of ['known-a', 'known-b', 'unmapped']) {
      const name = 'Msg_' + createHash('md5').update(peer).digest('hex')
      db.exec('CREATE TABLE ' + name + '(local_id INTEGER,local_type INTEGER,create_time INTEGER,message_content TEXT,real_sender_id INTEGER)')
      db.prepare('INSERT INTO ' + name + ' VALUES(1,1,1700000000,?,1)').run('synthetic-a')
      if (peer !== 'unmapped') db.prepare('INSERT INTO Name2Id VALUES(?)').run(peer)
    }
  } finally { db.close() }
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: [{ id: 'demo', platform: 'wechat', path: 'prepared.db', account: user }] }))
  const runtime = new McpRuntime({ manifest, stateDir: join(root, 'state'), timezone: 'UTC' })
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }) })
  const page = await findChats(runtime, { limit: 1 })
  const next = await findChats(runtime, { cursor: page.coverage!.next_cursor })
  for (const result of [page, next]) {
    assert.equal(result.coverage!.scan_complete, false)
    assert.deepEqual(result.coverage!.omissions.filter(item => item.reason === 'unidentified_chat_tables'), [{ reason: 'unidentified_chat_tables', count: 1 }])
  }
  const hits = await searchMessages(runtime, { query: { terms: ['synthetic-a'] },
    range: { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' } })
  assert.equal((hits.data.hits as unknown[]).length, 2)
  assert.equal(hits.coverage!.scan_complete, false)
  assert.deepEqual(hits.coverage!.omissions.filter(item => item.reason === 'unidentified_chat_tables'), [{ reason: 'unidentified_chat_tables', count: 1 }])
})
