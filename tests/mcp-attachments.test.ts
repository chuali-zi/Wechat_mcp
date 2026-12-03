import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import sharp from 'sharp'
import { accountScope, messageId } from '../shared/chat/ids'
import { McpRuntime } from '../mcp/runtime'
import { readMedia, resolveLocalAttachment } from '../mcp/media'
import { normalizeMessage } from '../shared/chat/normalize'

const md5 = (bytes: Buffer | string) => createHash('md5').update(bytes).digest('hex')
const account = 'synthetic-owner', session = 'synthetic-room', scope = accountScope(account)
// Solid red 16×16 generated with FFmpeg's color source and wrapped as a single hvc1 HEIF item.
const heic = Buffer.from('AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABOm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABWgAAABYAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABodmMxAAAAAL5pcHJwAAAAoGlwY28AAAB0aHZjQwEBYAAAAJAAAAAAAB7wAPz9+PgAAA8DoAABABhAAQwB//8BYAAAAwCQAAADAAADAB6VmAmhAAEAKEIBAQFgAAADAJAAAAMAAAMAHqCIRZZWaryvAWgIAAADAAgAAAMACECiAAEABkQBwXPQiQAAABRpc3BlAAAAAAAAABAAAAAQAAAAEHBpeGkAAAAAAwgICAAAABZpcG1hAAAAAAAAAAEAAQOBggMAAAAebWRhdAAAABIoAa8TgPUko/9oe7/OHn+hf4A=', 'base64')

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'prepared-media-')), stateDir = join(root, 'state')
  const png = await sharp({ create: { width: 20, height: 15, channels: 3, background: '#2211aa' } }).png().toBuffer()
  const file = Buffer.from('synthetic plain text')
  const bytes = [png, file, heic]
  const refs = [...bytes.map(md5), '0'.repeat(32), '1'.repeat(32), '2'.repeat(32)]
  const messageDB = new DatabaseSync(join(root, 'messages.db'))
  const table = 'Msg_' + md5(session)
  messageDB.exec(`CREATE TABLE Name2Id(user_name TEXT); INSERT INTO Name2Id VALUES ('synthetic-owner');
    CREATE TABLE ${table}(local_id INTEGER, server_id INTEGER, local_type INTEGER, sort_seq INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT)`)
  const rows = refs.map((hash, i) => {
    const record = { local_id: i + 1, server_id: String(i + 100), local_type: i === 1 ? 49 : 3, create_time: 1000 + i,
      message_content: i === 1 ? `<appmsg><title>../../outside.cmd</title><type>6</type><appattach><md5>${hash}</md5></appattach></appmsg>` : `<img md5="${hash}"/>` }
    messageDB.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?,1,?,?)')
      .run(record.local_id, record.server_id, record.local_type, i, record.create_time, record.message_content)
    return record
  })
  messageDB.close()
  const assetDB = new DatabaseSync(join(root,'assets.db'))
  assetDB.exec('CREATE TABLE prepared_asset(md5 TEXT PRIMARY KEY, mime_type TEXT, content BLOB)')
  const insert = assetDB.prepare('INSERT INTO prepared_asset VALUES (?,?,?)')
  bytes.forEach((b,i) => insert.run(refs[i], ['image/png','text/plain','image/heic'][i], b))
  insert.run(refs[4], 'image/png', png) // Digest intentionally mismatches.
  assetDB.prepare('INSERT INTO prepared_asset VALUES (?, ?, zeroblob(?))').run(refs[5], 'image/png', 64 * 1024 * 1024 + 1)
  assetDB.close()
  const manifest = join(root,'manifest.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: [
    { id: 'messages', role: 'message', platform: 'wechat', account, path: 'messages.db' },
    { id: 'assets', role: 'assets', platform: 'wechat', account, path: 'assets.db' },
  ] }))
  return { root, stateDir, manifest, png, file, rows, ids: rows.map(r => messageId(scope, session, r)),
    close: () => rmSync(root, { recursive: true, force: true }) }
}

test('production stdio returns verified file copies, image previews, original PNG and a worker-decoded HEIC', async () => {
  const f = await fixture(), client = new Client({ name: 'prepared-media-synthetic', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [join(process.cwd(), 'build/mcp/server.cjs'), '--manifest', f.manifest, '--state-dir', f.stateDir], env: { PATH: f.root }, stderr: 'pipe' })
  const call = async (id: string, args: Record<string, any>) => client.callTool({ name: 'get_media', arguments: { message_id: id, ...args } })
  try {
    await client.connect(transport)
    const available = (await call(f.ids[0], {})).structuredContent as any
    assert.equal(available.data.verification, 'indexed')
    const original = await call(f.ids[0], { representation: 'image', quality: 'original' })
    assert.deepEqual(Buffer.from((original.content as any[])[1].data, 'base64'), f.png)
    const preview = await call(f.ids[0], { representation: 'image', quality: 'preview' })
    assert.equal((preview.content as any[])[1].mimeType, 'image/jpeg')
    const converted = await call(f.ids[2], { representation: 'image', quality: 'original' })
    const decoded = await sharp(Buffer.from((converted.content as any[])[1].data, 'base64')).metadata()
    assert.deepEqual([decoded.format, decoded.width, decoded.height], ['jpeg', 16, 16])
    const attachment = async () => (await client.callTool({ name: 'get_attachment', arguments: { attachment_id: 'att:' + f.ids[1] } })).structuredContent as any
    const copy = (await attachment()).data.local_path
    assert.equal(basename(copy), 'attachment.txt')
    assert.deepEqual(readFileSync(copy), f.file)
    assert.ok(copy.startsWith(join(f.stateDir, 'media-cache')))
    if (process.platform !== 'win32') assert.equal(statSync(copy).mode & 0o777, 0o600)
    assert.notEqual((await attachment()).data.local_path, copy)
    assert.equal(((await call(f.ids[3], {})).structuredContent as any).data.reason, 'prepared_asset_missing')
    assert.equal(((await call(f.ids[4], { representation: 'image' })).structuredContent as any).data.reason, 'asset_integrity_check_failed')
    assert.equal(((await call(f.ids[5], { representation: 'image' })).structuredContent as any).data.availability, 'too_large')
  } finally { await client.close(); f.close() }
})

test('asset lookups restrict source role/account, reject output symlinks, and honor cancellation', async () => {
  const f = await fixture()
  const runtime = new McpRuntime({ manifest: f.manifest, stateDir: f.stateDir })
  const outside = join(f.root, 'unrelated')
  mkdirSync(outside)
  mkdirSync(f.stateDir)
  symlinkSync(outside, join(f.stateDir, 'media-cache'), process.platform === 'win32' ? 'junction' : 'dir')
  try {
    const message = normalizeMessage(f.rows[1], { accountId: account, accountScope: scope, sessionId: session })
    assert.equal((await resolveLocalAttachment({ catalog: runtime.catalog, accountId: 'another' }, message)).available, false)
    assert.equal((await resolveLocalAttachment(runtime, message)).available, true)
    await assert.rejects(readMedia(runtime, f.ids[1], { representation: 'file' }), { code: 'MEDIA_EXPORT_UNAVAILABLE' })
    assert.deepEqual(readdirSync(outside), [])
    await assert.rejects(readMedia(runtime, f.ids[0], {}, AbortSignal.abort()), { code: 'CANCELLED' })
    const wrong = messageId(accountScope('unrelated'), session, f.rows[0])
    assert.equal((await readMedia(runtime, wrong)).data.reason, 'invalid_message_id')
  } finally { await runtime.close(); f.close() }
})
