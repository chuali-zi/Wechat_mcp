import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const bundle = resolve(process.argv[2])
const machine = process.platform === 'win32' ? 'node.exe' : 'node'
const runtime = join(bundle, 'runtime', machine)
const entry = join(bundle, 'build', 'mcp', 'server.cjs')
const temp = mkdtempSync(join(tmpdir(), 'wechat portable fixture '))
const client = new Client({ name: 'portable-smoke', version: '1' })

// Exercise the packaged server and its native codec using synthetic files only.
async function checkAttachments(publish, contacts) {
  const md5 = bytes => createHash('md5').update(bytes).digest('hex')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAC0lEQVQImWNgwAQAABQAAWX1h1kAAAAASUVORK5CYII=', 'base64')
  const file = Buffer.from('portable fixture document')
  const peer = 'portable-fixture-chat'
  const messages = { ...contacts, id: 'messages', role: 'message', path: 'messages.db' }
  const assets = { ...contacts, id: 'assets', role: 'assets', path: 'assets.db' }
  const db = new DatabaseSync(join(temp, messages.path))
  try {
    const table = 'Msg_' + md5(peer)
    db.exec(`CREATE TABLE Name2Id(user_name TEXT); CREATE TABLE SessionTable(username TEXT PRIMARY KEY, last_timestamp INTEGER);
      CREATE TABLE ${table}(local_id INTEGER, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT)`)
    db.prepare('INSERT INTO Name2Id VALUES(?)').run(contacts.account)
    db.prepare('INSERT INTO SessionTable VALUES(?, ?)').run(peer, 1700000002)
    const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?, ?, ?, ?, 1, ?, ?)')
    insert.run(1, 1, 3, 1, 1700000001, `<img md5="${md5(png)}"/>`)
    insert.run(2, 2, 49, 2, 1700000002, `<appmsg><title>portable.txt</title><type>6</type><appattach><md5>${md5(file)}</md5></appattach></appmsg>`)
  } finally { db.close() }
  const storage = new DatabaseSync(join(temp, assets.path))
  try {
    storage.exec('CREATE TABLE prepared_asset(md5 TEXT PRIMARY KEY, mime_type TEXT, content BLOB)')
    const insert = storage.prepare('INSERT INTO prepared_asset VALUES(?, ?, ?)')
    insert.run(md5(png), 'image/png', png)
    insert.run(md5(file), 'text/plain', file)
  } finally { storage.close() }
  publish([contacts, messages, assets])
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.structuredContent?.success, true, name + ' ' + (result.structuredContent?.error?.code || ''))
    return result
  }
  const found = await call('find_chats', { query: peer })
  const chat_id = found.structuredContent.data.chats[0].id
  const range = { start: '2023-11-14T00:00:00Z', end: '2023-11-15T00:00:00Z' }
  const list = await call('list_attachments', { chat_id, range })
  const records = list.structuredContent.data.messages
  assert.equal(records.length, 2)
  const image = records.find(row => row.type === 'image')
  const doc = records.find(row => row.type === 'file')
  const filtered = await call('list_attachments', { chat_id, range, name: 'portab', extension: '.TXT' })
  assert.deepEqual(filtered.structuredContent.data.messages.map(row => row.id), [doc.id])
  const viewed = await call('get_media', { message_id: image.id, representation: 'image', quality: 'preview' })
  const preview = viewed.content.find(block => block.type === 'image')
  assert.equal(preview?.mimeType, 'image/jpeg')
  assert.deepEqual(Buffer.from(preview.data, 'base64').subarray(0, 3), Buffer.from([255, 216, 255]))
  const copied = await call('get_attachment', { attachment_id: doc.attachment.id })
  assert.deepEqual(readFileSync(copied.structuredContent.data.local_path), file)
}

try {
  const empty = join(temp, 'empty path')
  mkdirSync(empty)
  const env = {
    PATH: empty, HOME: temp, APPDATA: temp, LOCALAPPDATA: temp, USERPROFILE: temp,
    XDG_CONFIG_HOME: temp, XDG_DATA_HOME: temp, TEMP: temp, TMP: temp,
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
  }
  const db = new DatabaseSync(join(temp, 'source.db'))
  db.exec('CREATE TABLE contact (username TEXT PRIMARY KEY, nick_name TEXT)')
  db.close()
  const manifest = join(temp, 'fixture.json')
  const contacts = { id: 'contacts', platform: 'wechat', role: 'contact', account: 'fixture-owner', path: 'source.db' }
  function publish(sources) {
    const next = manifest + '.next'
    writeFileSync(next, JSON.stringify({ version: 1, sources }), { flag: 'wx' })
    renameSync(next, manifest)
  }
  publish([contacts])
  const args = ['--manifest', manifest, '--state-dir', join(temp, 'state'), '--print-config']
  // Use the POSIX launcher when possible. Windows MCP clients start the bundled exe directly.
  const print = process.platform === 'win32'
    ? spawnSync(runtime, [entry, ...args], { env, cwd: temp, encoding: 'utf8', timeout: 15000 })
    : spawnSync(join(bundle, 'wechat-mcp'), args, { env, cwd: temp, encoding: 'utf8', timeout: 15000 })
  assert.equal(print.status, 0, print.error?.message || print.stderr)
  const registration = JSON.parse(print.stdout).mcpServers['wechat-mcp']
  assert.equal(resolve(registration.command), runtime)
  assert.equal(resolve(registration.args[0]), entry)
  const transport = new StdioClientTransport({ ...registration, env, cwd: temp, stderr: 'pipe' })
  await client.connect(transport, { timeout: 15000 })
  const { tools } = await client.listTools()
  assert.ok(tools.some(tool => tool.name === 'inspect_schema'))
  const result = await client.callTool({ name: 'inspect_schema', arguments: { source_id: 'contacts' } })
  assert.equal(result.isError, undefined)
  assert.equal(result.structuredContent?.success, true)
  assert.ok(JSON.stringify(result.structuredContent.data).includes('nick_name'))
  // Publish a closed, versioned SQLite snapshot while the same packaged server is connected.
  const added = { ...contacts, id: 'new-contacts', path: 'new-contacts.db' }
  const incoming = new DatabaseSync(join(temp, added.path))
  try {
    incoming.exec("CREATE TABLE contact(username TEXT PRIMARY KEY); INSERT INTO contact VALUES('portable-fixture')")
  } finally { incoming.close() }
  publish([contacts, added])
  const query = { name: 'read_table_rows', arguments: { source_id: added.id, table: 'contact', columns: ['username'] } }
  const reloaded = await client.callTool(query)
  assert.equal(reloaded.structuredContent?.success, true)
  assert.deepEqual(reloaded.structuredContent.data.rows.map(row => row.values), [['portable-fixture']])
  publish([contacts])
  const revoked = await client.callTool(query)
  assert.equal(revoked.isError, true)
  assert.equal(revoked.structuredContent?.error?.code, 'SOURCE_UNKNOWN')
  await checkAttachments(publish, contacts)
  const codec = spawnSync(runtime, ['-e', "require('heic-decode');require('sharp')({ create:{ width:1,height:1,channels:3,background:'black' } }).png().toBuffer().catch(() => { process.exitCode=1 })"],
    { env, cwd: bundle, encoding: 'utf8', timeout: 15000 })
  assert.equal(codec.status, 0, codec.error?.message || codec.stderr)
  console.log(JSON.stringify({ packaged_stdio: true, schema_verified: true, hot_reload_verified: true, image_preview: true, file_export: true, available_tools: tools.length, path_entries_with_programs: 0, codecs_loaded: true }))
} finally {
  await client.close()
  rmSync(temp, { recursive: true, force: true })
}
