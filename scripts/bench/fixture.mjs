import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const dimensions = {
  contacts: 25_000, shards: 8, tablesPerShard: 96, messagesPerShard: 2048, pageSize: 24
}
export const owner = 'synthetic-owner'
export const chat = 'synthetic-peer'
export const firstTime = 1_700_000_000
export const contactTargets = [12, 13471, 23456].map(i => 'contact-' + i)
const hash = (algorithm, value) => createHash(algorithm).update(value).digest('hex')
const msgTable = name => 'Msg_' + hash('md5', name)

export function createFixture(root) {
  const accountRoot = join(root, owner, 'db_storage')
  const legacyState = join(root, 'legacy-state')
  mkdirSync(accountRoot, { recursive: true })
  const normalizedRoot = process.platform === 'win32' ? accountRoot.toLowerCase() : accountRoot
  const snapshot = join(legacyState, 'snapshots', hash('sha256', normalizedRoot))
  const data = join(snapshot, 'prepared')
  const sources = []
  function source(id, role, rel, populate) {
    const path = join(data, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    const db = new DatabaseSync(path)
    try {
      db.exec('BEGIN')
      populate(db)
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    sources.push({ id, platform: 'wechat', role, account: owner, path: relative(root, path) })
  }
  source('contacts', 'contact', 'contact/contact.db', db => {
    db.exec('CREATE TABLE contact(username TEXT PRIMARY KEY, alias TEXT, nick_name TEXT, remark TEXT, local_type INTEGER)')
    const insert = db.prepare('INSERT INTO contact VALUES(?, ?, ?, ?, 1)')
    for (let n = 0; n < dimensions.contacts; n++) insert.run('contact-' + n, '', 'label-' + n, '')
  })
  const fields = '(local_id INTEGER, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT, WCDB_CT_message_content INTEGER)'
  for (let shard = 0; shard < dimensions.shards; shard++) {
    source('shard-' + shard, 'message', 'message/message_' + shard + '.db', db => {
      db.exec('CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY)')
      db.prepare('INSERT INTO Name2Id(rowid, user_name) VALUES(1, ?)').run(owner)
      const table = msgTable(chat)
      db.exec('CREATE TABLE ' + table + fields)
      db.exec('CREATE INDEX ordered_page ON ' + table + '(create_time, sort_seq, local_id)')
      for (let room = 1; room < dimensions.tablesPerShard; room++) {
        db.exec('CREATE TABLE ' + msgTable('empty-room-' + room) + fields)
      }
      const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?, ?, 1, ?, 1, ?, ?, 0)')
      for (let n = 0; n < dimensions.messagesPerShard; n++) {
        const id = n * dimensions.shards + shard + 1
        insert.run(n + 1, id, id, firstTime + id, 'synthetic-' + id)
      }
    })
  }
  const manifest = join(root, 'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources }))
  const files = sources.map(s => relative(data, join(root, s.path)).replaceAll('\\', '/'))
  writeFileSync(join(snapshot, 'active.json'), JSON.stringify({ directory: data, files, accountId: owner }))
  return { manifest, accountRoot, legacyState }
}
