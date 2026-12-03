import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import sharp from 'sharp'

const server = fileURLToPath(new URL('../build/mcp/server.cjs', import.meta.url))
const md5 = value => createHash('md5').update(value).digest('hex')
const owner = 'media-fixture-owner', room = 'media-fixture@chatroom', peer = 'media-fixture-peer'
const baseTime = Date.UTC(2024, 5, 2) / 1000
const time = offset => new Date((baseTime + offset) * 1000).toISOString()
const range = { start: time(0), end: time(600) }
const asImage = result => result.content.find(item => item.type === 'image')

function fileRecord(title, key, extension) {
  return `<appmsg><title><![CDATA[${title}]]></title><type>6</type><appattach><md5>${key}</md5><fileext>${extension}</fileext></appattach></appmsg>`
}

function database(path, populate) {
  const db = new DatabaseSync(path)
  try { populate(db) } finally { db.close() }
}

async function fixture(root) {
  const original = await sharp({ create: { width: 80, height: 40, channels: 3, background: 'blue' } }).png().toBuffer()
  const thumb = await sharp({ create: { width: 8, height: 4, channels: 3, background: 'red' } }).png().toBuffer()
  // A valid PNG header whose dimensions can be parsed, with an incomplete pixel payload.
  const truncated = original.subarray(0, original.indexOf('IDAT') + 12)
  const text = Buffer.from('PRIVATE-MEDIA-FIXTURE\n会议资料🙂\n')
  const amended = Buffer.from('PRIVATE-MEDIA-FIXTURE\n第二份附件\n')
  const unrecognized = Buffer.from([0, 4, 12, 18, 9])
  const badDigest = md5('different bytes')
  const absent = md5('never supplied')
  const filename = 'Re\u0301sume\u0301.TXT'

  database(join(root, 'messages.db'), db => {
    db.exec(`CREATE TABLE contact(username TEXT PRIMARY KEY, nick_name TEXT, local_type INTEGER);
      CREATE TABLE SessionTable(username TEXT PRIMARY KEY, last_timestamp INTEGER);
      CREATE TABLE Name2Id(user_name TEXT)`)
    const insertContact = db.prepare('INSERT INTO contact VALUES(?,?,?)')
    insertContact.run(room, 'Fixture Group', 2)
    insertContact.run(peer, 'Fixture Peer', 1)
    insertContact.run(owner, 'Fixture Owner', 1)
    db.prepare('INSERT INTO Name2Id VALUES(?),(?)').run(owner, peer)
    db.exec('BEGIN')
    for (const [chat, baseId] of [[room, 1000], [peer, 2000]]) {
      db.prepare('INSERT INTO SessionTable VALUES(?,?)').run(chat, baseTime + 510)
      const table = 'Msg_' + md5(chat)
      db.exec(`CREATE TABLE ${table}(local_id INTEGER PRIMARY KEY, server_id INTEGER, sort_seq INTEGER, local_type INTEGER,
        create_time INTEGER, real_sender_id INTEGER, message_content TEXT);
        CREATE INDEX time_${table} ON ${table}(create_time,sort_seq,local_id)`)
      const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?,?,?,?)')
      const add = (id, kind, sender, body) => insert.run(id, baseId + id, id, kind, baseTime + id, sender, body)
      if (chat === peer) {
        add(10, 49, 2, fileRecord(filename, md5(amended), 'txt'))
        add(11, 49, 2, fileRecord('release.TAR.GZ', absent, 'gz'))
        continue
      }
      add(1, 49, 1, fileRecord(filename, md5(amended), 'txt'))
      for (let i = 2; i < 220; i++) add(i, 1, 2, 'filler')
      add(220, 1, 2, 'context before file')
      add(221, 49, 2, fileRecord(filename, md5(text), 'txt'))
      add(222, 1, 2, 'context after file')
      add(223, 49, 2, fileRecord('Different.TXT', md5(amended), 'txt'))
      for (let i = 224; i < 500; i++) add(i, 1, 2, 'filler')
      add(500, 49, 2, fileRecord(filename, md5(amended), 'txt'))
      add(501, 49, 2, fileRecord('Résumé.csv', absent, 'csv'))
      add(502, 3, 2, `<img origmd5="${md5(original)}" thumbmd5="${md5(thumb)}"/>`)
      add(503, 3, 2, `<img thumbmd5="${md5(thumb)}"/>`)
      add(504, 3, 2, `<img md5="${badDigest}"/>`)
      add(505, 3, 2, `<img md5="${md5(unrecognized)}"/>`)
      add(506, 3, 2, `<img origmd5="${md5(truncated)}"/>`)
    }
    db.exec('COMMIT')
  })
  database(join(root, 'assets.db'), db => {
    db.exec('CREATE TABLE prepared_asset(md5 TEXT PRIMARY KEY, mime_type TEXT, content BLOB, variant TEXT)')
    const add = db.prepare('INSERT INTO prepared_asset VALUES(?,?,?,?)')
    add.run(md5(original), 'image/jpeg', original, 'original')
    add.run(md5(thumb), 'image/png', thumb, 'thumbnail')
    add.run(md5(text), 'text/plain', text, null)
    add.run(md5(amended), 'text/plain', amended, null)
    add.run(badDigest, 'image/png', original, null)
    add.run(md5(unrecognized), 'image/png', unrecognized, null)
    add.run(md5(truncated), 'image/png', truncated, 'original')
  })
  const manifest = join(root, 'manifest.json')
  const sources = [
    { id: 'messages', path: 'messages.db', role: 'message', account: owner, platform: 'wechat' },
    { id: 'assets', path: 'assets.db', role: 'assets', account: owner, platform: 'wechat' },
  ]
  const publish = entries => {
    writeFileSync(manifest + '.new', JSON.stringify({ version: 1, sources: entries }))
    renameSync(manifest + '.new', manifest)
  }
  publish(sources)
  return { original, text, amended, manifest, sources, publish }
}

test('multimodal lookup and retrieval from a connected stdio client', async t => {
  const root = mkdtempSync(join(tmpdir(), 'stdio-media-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const f = await fixture(root)
  const empty = join(root, 'empty-bin')
  mkdirSync(empty)
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: empty, stderr: 'pipe',
    args: [server, '--manifest', f.manifest, '--state-dir', join(root, 'state'), '--account', owner, '--timezone', 'UTC'],
    env: { PATH: empty, Path: empty, HOME: empty, USERPROFILE: empty, APPDATA: empty, LOCALAPPDATA: empty },
  })
  const logs = []
  transport.stderr.on('data', chunk => logs.push(chunk.toString()))
  const client = new Client({ name: 'multimodal-fixture', version: '1' })
  try {
    await client.connect(transport)
    const call = (name, args) => client.callTool({ name, arguments: args })
    const ok = async (name, args) => {
      const result = await call(name, args)
      assert.equal(result.structuredContent?.success, true, name + ' ' + result.structuredContent?.error?.code)
      return result
    }
    const findChat = async (kind, query) => {
      const response = (await ok('find_chats', { kind, query })).structuredContent
      assert.equal(response.data.chats.length, 1)
      return response.data.chats[0].id
    }
    const group = await findChat('group', 'Fixture Group')
    const privateChat = await findChat('private', 'Fixture Peer')
    const list = async args => (await ok('list_attachments', args)).structuredContent
    const media = (id, args = {}) => ok('get_media', { message_id: id, ...args })

    await t.test('filter group and private files, paginate sparse matches, resolve sender and context', async () => {
      const privatePage = await list({ chat_id: privateChat, kind: 'file', range, extension: '.tar.GZ' })
      assert.deepEqual(privatePage.data.messages.map(row => row.attachment.name), ['release.TAR.GZ'])
      const sender = privatePage.data.messages[0].sender_id
      assert.ok(sender)
      const filter = { chat_id: group, range, kind: 'file', direction: 'asc', name: 'RÉSUMÉ', extension: '.tXt', sender_ids: [sender] }
      const first = await list({ ...filter, limit: 1 })
      const msg = first.data.messages[0]
      assert.equal(msg.sent_at, time(221))
      assert.equal(msg.chat_id, group)
      assert.equal(msg.sender_id, sender)
      assert.ok(first.data.people[sender])
      assert.ok(first.data.chats[group])
      assert.ok(first.coverage.next_cursor)
      const more = await list({ cursor: first.coverage.next_cursor })
      assert.deepEqual(more.data.messages.map(row => row.sent_at), [time(500)])
      assert.notEqual(msg.id, more.data.messages[0].id)
      const narrowed = await list({ ...filter, range: { start: time(221), end: time(500) } })
      assert.deepEqual(narrowed.data.messages.map(row => row.id), [msg.id])
      const context = (await ok('get_message_context', { message_ids: [msg.id], before: 1, after: 1 })).structuredContent.data.messages
      assert.deepEqual([context[0].text, context[1].id, context[2].text], ['context before file', msg.id, 'context after file'])
      const exported = []
      for (const row of [msg, more.data.messages[0]]) {
        const data = (await ok('get_attachment', { attachment_id: row.attachment.id })).structuredContent.data
        assert.equal(data.verification, 'md5')
        exported.push(data.local_path)
      }
      assert.notEqual(exported[0], exported[1])
      assert.deepEqual(exported.map(path => readFileSync(path)), [f.text, f.amended])
      const extracted = (await media(msg.id, { representation: 'text' })).structuredContent.data
      assert.equal(extracted.text, f.text.toString('utf8'))
    })

    await t.test('preview thumbnail, export verified original, report MIME conflict and unavailable variants', async () => {
      const page = await list({ chat_id: group, range, kind: 'image', direction: 'asc' })
      const [full, small, badHash, bytes, damaged] = page.data.messages
      assert.equal(page.data.messages.length, 5)
      const metadata = (await media(full.id)).structuredContent.data
      assert.equal(metadata.verification, 'indexed')
      assert.equal(metadata.declared_mime_type, 'image/jpeg')
      assert.equal(metadata.detected_mime_type, 'image/png')
      assert.deepEqual([metadata.source_width, metadata.source_height], [80, 40])
      const original = await media(full.id, { representation: 'image', quality: 'original' })
      assert.equal(original.structuredContent.data.original_confirmed, true)
      assert.ok(original.structuredContent.data.format_warnings.includes('mime_mismatch'))
      assert.equal(asImage(original).mimeType, 'image/png')
      assert.deepEqual(Buffer.from(asImage(original).data, 'base64'), f.original)
      const copy = (await ok('get_attachment', { attachment_id: full.attachment.id, require_confirmed_original: true })).structuredContent.data
      assert.equal(copy.original_confirmed, true)
      assert.deepEqual(readFileSync(copy.local_path), f.original)
      const preview = await media(full.id, { representation: 'image', quality: 'preview' })
      const info = await sharp(Buffer.from(asImage(preview).data, 'base64')).metadata()
      assert.deepEqual([info.width, info.height], [8, 4])
      const thumb = await media(small.id, { representation: 'image', quality: 'preview' })
      assert.ok(asImage(thumb))
      const denied = await media(small.id, { representation: 'image', quality: 'original' })
      assert.equal(denied.structuredContent.data.reason, 'original_not_available')
      assert.equal(asImage(denied), undefined)
      const corrupt = await media(badHash.id, { representation: 'image' })
      assert.equal(corrupt.structuredContent.data.reason, 'asset_integrity_check_failed')
      const unsupported = await media(bytes.id, { representation: 'image' })
      assert.ok(unsupported.structuredContent.data.reason)
      assert.notEqual(unsupported.structuredContent.data.availability, 'available')
      const truncated = await media(damaged.id, { representation: 'image', quality: 'original' })
      assert.equal(truncated.structuredContent.data.availability, 'decode_failed')
      const damagedCopy = await ok('get_attachment', { attachment_id: damaged.attachment.id, quality: 'original' })
      assert.equal(damagedCopy.structuredContent.data.availability, 'decode_failed')
      for (const failed of [denied, corrupt, unsupported, truncated, damagedCopy]) {
        assert.equal(asImage(failed), undefined)
        assert.equal(failed.structuredContent.data.local_path, undefined)
      }
    })

    await t.test('asset revoke and restore invalidates cached availability and old attachment cursor in same server', async () => {
      const pid = transport.pid
      const args = { chat_id: group, kind: 'file', range, limit: 1, direction: 'asc' }
      const page = await list(args)
      const attachment = page.data.messages[0]
      assert.equal(attachment.attachment.downloaded, true)
      assert.ok(page.coverage.next_cursor)
      f.publish([f.sources[0]])
      const missing = await ok('get_attachment', { attachment_id: attachment.attachment.id })
      assert.equal(missing.structuredContent.data.reason, 'prepared_asset_missing')
      assert.equal(missing.structuredContent.data.local_path, undefined)
      assert.equal((await list(args)).data.messages[0].attachment.downloaded, false)
      const stale = await call('list_attachments', { cursor: page.coverage.next_cursor })
      assert.equal(stale.isError, true)
      assert.equal(stale.structuredContent.error.code, 'CURSOR_STALE')
      f.publish(f.sources)
      const restored = await ok('get_attachment', { attachment_id: attachment.attachment.id })
      assert.deepEqual(readFileSync(restored.structuredContent.data.local_path), f.amended)
      assert.equal(transport.pid, pid)
    })

    await t.test('local content search distinguishes UTF-8 matches, absent files and pictures', async () => {
      const firstText = (await list({ chat_id: group, kind: 'file', range: { start: time(221), end: time(222) } })).data.messages[0]
      const secondText = (await list({ chat_id: group, kind: 'file', range: { start: time(500), end: time(501) } })).data.messages[0]
      const missing = (await list({ chat_id: group, kind: 'file', range, extension: '.csv' })).data.messages[0]
      const picture = (await list({ chat_id: group, kind: 'image', range, direction: 'asc', limit: 1 })).data.messages[0]
      const attachment_ids = [firstText, secondText, missing, picture].map(row => row.attachment.id)
      const response = await ok('search_attachment_text', { attachment_ids, query: '会议资料' })
      const rows = response.structuredContent.data.results
      assert.deepEqual(rows.map(row => row.status), ['matched', 'no_match', 'unreadable', 'unreadable'])
      assert.equal(rows[0].match_count, 1)
      assert.ok(rows[0].first_excerpt.includes('会议资料'))
      assert.equal(rows[2].first_excerpt, null)
      assert.equal(rows[3].first_excerpt, null)
    })
  } finally {
    await client.close()
    const stderr = logs.join('')
    for (const secret of [root, peer, 'PRIVATE-MEDIA-FIXTURE', 'Résumé.csv']) assert.ok(!stderr.includes(secret))
  }
})
