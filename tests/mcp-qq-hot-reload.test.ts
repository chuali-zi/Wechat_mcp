import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Catalog } from '../mcp/prepared/catalog'
import { QQReader } from '../mcp/prepared/qq'

test('QQ reuses message activity and unchanged profiles when only one prepared source changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-reload-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let stamp = Date.now()
  const queryFile = (file: string, sql: string) => {
    const db = new DatabaseSync(join(dir, file))
    try { db.exec(sql) } finally { db.close() }
    stamp += 1000
    const date = new Date(stamp)
    utimesSync(join(dir, file), date, date)
  }
  const messageColumns = '("40001" INTEGER PRIMARY KEY, "40030" INTEGER, "40033" INTEGER, "40050" INTEGER, "40013" INTEGER, "40800" BLOB)'
  queryFile('messages.db', `CREATE TABLE c2c_msg_table ${messageColumns};
    CREATE TABLE group_msg_table ${messageColumns};
    INSERT INTO c2c_msg_table VALUES(1,101,101,900,0,NULL);
    INSERT INTO group_msg_table VALUES(1,202,101,1000,0,NULL)`)
  queryFile('groups.db', 'CREATE TABLE group_list("60001" INTEGER PRIMARY KEY, "60007" TEXT); INSERT INTO group_list VALUES(202,\'Original group\')')
  queryFile('users.db', 'CREATE TABLE profile_info_v6("1002" INTEGER PRIMARY KEY, "20009" TEXT); INSERT INTO profile_info_v6 VALUES(101,\'Original profile\')')
  const manifest = join(dir, 'sources.json')
  const sources = ['messages','groups','users'].map(id => ({ id, platform: 'qq', account: '100', path: id + '.db' }))
  writeFileSync(manifest, JSON.stringify({ version: 1, sources }))
  const catalog = new Catalog(manifest)
  const reader = new QQReader(catalog)
  const scanned = { messages: 0, groups: 0, profiles: 0 }
  const prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, 'prepare', function(this: DatabaseSync, sql: string) {
    if (sql.includes('GROUP BY kind, peer')) scanned.messages++
    if (sql.includes('FROM main."group_list"')) scanned.groups++
    if (sql.includes('FROM main."profile_info_v6"')) scanned.profiles++
    return prepare.call(this, sql)
  })
  try {
    const first = await reader.run('find_chats', {})
    assert.deepEqual(first.data.chats.map((c: any) => c.name), ['Original group', 'Original profile'])
    assert.deepEqual(scanned, { messages: 1, groups: 1, profiles: 1 })
    queryFile('groups.db', 'UPDATE group_list SET "60007"=\'Renamed fixture group\'')
    await assert.rejects(reader.run('find_chats', {}, first.revision), { code: 'CURSOR_STALE' })
    const changed = await reader.run('find_chats', {})
    assert.deepEqual(changed.data.chats.map((c: any) => c.name), ['Renamed fixture group', 'Original profile'])
    assert.deepEqual(scanned, { messages: 1, groups: 2, profiles: 1 })

    queryFile('messages.db', 'INSERT INTO c2c_msg_table VALUES(2,101,101,1001,0,NULL)')
    const next = await reader.run('find_chats', {})
    assert.equal(next.data.chats[0].message_count, 2)
    assert.equal(next.data.chats[0].name, 'Original profile')
    assert.deepEqual(scanned, { messages: 2, groups: 2, profiles: 1 })

    queryFile('users.db', 'DELETE FROM profile_info_v6')
    const last = await reader.run('find_chats', {})
    assert.equal(last.data.chats[0].name, '101')
    assert.deepEqual(scanned, { messages: 2, groups: 2, profiles: 2 })
    const renamed = { ...sources[0], chat_names: { 'qq:100:private:101': 'Operator label' } }
    writeFileSync(manifest, JSON.stringify({ version: 1, sources: [renamed, ...sources.slice(1)] }))
    assert.equal(catalog.refreshManifest(true).updated, 1)
    await assert.rejects(reader.run('find_chats', {}, last.revision), { code: 'CURSOR_STALE' })
    assert.equal((await reader.run('find_chats', {})).data.chats[0].name, 'Operator label')
    assert.deepEqual(scanned, { messages: 2, groups: 2, profiles: 2 })
  } finally { reader.clear(); catalog.close() }
})
