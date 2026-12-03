import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Catalog } from '../mcp/prepared/catalog'
import { WechatReader } from '../mcp/prepared/wechat'

const tableOf = (user: string) => 'Msg_' + createHash('md5').update(user).digest('hex')
function shard(file: string, names: string[], chats: string[]) {
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE Name2Id(user_name TEXT)')
    const add = db.prepare('INSERT INTO Name2Id VALUES(?)')
    for (const name of names) add.run(name)
    for (const user of chats) db.exec('CREATE TABLE ' + tableOf(user) +
      '(local_id INTEGER PRIMARY KEY,local_type INTEGER,create_time INTEGER,message_content TEXT,real_sender_id INTEGER)')
  } finally { db.close() }
}

// Count SQL statements on real catalog handles; retain the underlying read-only authorizer.
class CountingCatalog extends Catalog {
  readonly nameScans = new Map<string, number>()
  revisionChecks = 0
  private wrappers = new WeakMap<DatabaseSync, DatabaseSync>()
  override revision(id: string) { this.revisionChecks++; return super.revision(id) }
  override open(id: string) {
    const original = super.open(id)
    let wrapper = this.wrappers.get(original)
    if (!wrapper) {
      wrapper = new Proxy(original, { get: (target, key) => {
        if (key === 'prepare') return (sql: string) => {
          if (sql === 'SELECT user_name FROM Name2Id') this.nameScans.set(id, (this.nameScans.get(id) ?? 0) + 1)
          return target.prepare(sql)
        }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      this.wrappers.set(original, wrapper)
    }
    return wrapper
  }
}

test('hot refresh scans changed shard names, retains unchanged indexes, and resolves new hashes across shard boundaries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wechat-reload-names-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'prepared.json')
  const save = (a: string) => writeFileSync(manifest, JSON.stringify({ version: 1, sources: [
    { id: 'a', path: a, platform: 'wechat' }, { id: 'b', path: 'b.db', platform: 'wechat' },
  ] }))
  shard(join(dir, 'a.db'), ['alpha'], ['alpha', 'unidentified'])
  shard(join(dir, 'b.db'), ['bravo', 'new-in-a'], ['bravo'])
  shard(join(dir, 'a2.db'), [], ['alpha', 'unidentified'])
  shard(join(dir, 'a3.db'), ['alpha'], ['alpha', 'unidentified', 'new-in-a'])
  save('a.db')
  const catalog = new CountingCatalog(manifest), reader = new WechatReader(catalog, 'owner')
  t.after(() => { reader.close(); catalog.close() })
  const options = { includeObserved: true, observedOnly: true }
  const initial = reader.snapshot()
  const beforeInner = catalog.revisionChecks
  const users = (rows: any) => rows.contacts.map((row: any) => row.username).sort()
  assert.deepEqual(users(reader.call('getContactsCompact', options, initial)), ['alpha','bravo'])
  reader.status(initial)
  assert.equal(catalog.revisionChecks, beforeInner)
  assert.deepEqual([...catalog.nameScans], [['a',1],['b',1]])
  save('a2.db')
  catalog.refreshManifest(true)
  const updated = reader.snapshot()
  assert.throws(() => reader.call('getContactsCompact', options, initial), { code: 'CURSOR_STALE' })
  const after = reader.call('getContactsCompact', options, updated)
  assert.deepEqual(users(after), ['bravo'])
  assert.equal(after.unidentified, 2)
  assert.deepEqual([...catalog.nameScans], [['a',2],['b',1]])
  save('a3.db')
  catalog.refreshManifest(true)
  assert.deepEqual(users(reader.call('getContactsCompact', options)), ['alpha','bravo','new-in-a'])
  assert.deepEqual([...catalog.nameScans], [['a',3],['b',2]])
})
