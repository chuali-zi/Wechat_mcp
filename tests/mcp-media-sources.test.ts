import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { McpRuntime } from '../mcp/runtime'
import { readMedia } from '../mcp/media'
import { accountScope, messageId } from '../shared/chat/ids'
import { attachmentMetadata } from '../shared/chat/attachment'

const hash = (bytes: Buffer | string) => createHash('md5').update(bytes).digest('hex')

function rgbBitmap() {
  const bytes = Buffer.alloc(62)
  bytes.write('BM'); bytes.writeUInt32LE(bytes.length, 2); bytes.writeUInt32LE(54, 10); bytes.writeUInt32LE(40, 14)
  bytes.writeInt32LE(2, 18); bytes.writeInt32LE(1, 22); bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(24, 28)
  // Two red BGR pixels followed by two bytes of row padding.
  bytes[56] = bytes[59] = 255
  return bytes
}

test('separate asset declarations cannot promote the same thumbnail to original; UTF-8 empty file and BMP are bounded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fixture-assets-')), manifest = join(root, 'manifest.json')
  const owner = 'fixture', session = 'fixture-peer', table = 'Msg_' + hash(session)
  const bitmap = rgbBitmap(), thumb = await sharp({create:{width:2,height:2,channels:3,background:'black'}}).png().toBuffer()
  const empty = Buffer.alloc(0), damaged = bitmap.subarray(0, 59), compressed = Buffer.from(bitmap)
  compressed.writeUInt32LE(1, 30)
  const path = join(root, 'messages.db'), db = new DatabaseSync(path)
  const rows = [thumb, bitmap, empty, damaged, compressed].map((bytes, i) => ({
    local_id: i + 1, server_id: i + 10, local_type: i === 2 ? 49 : 3, create_time: 123,
    message_content: i === 2 ? `<appmsg md5="${hash(bytes)}"><type>6</type><title>empty.txt</title><appattach></appattach></appmsg>`
      : `<img origmd5="${hash(bytes)}"/>`,
  }))
  db.exec(`CREATE TABLE Name2Id(user_name TEXT); INSERT INTO Name2Id VALUES('fixture');
    CREATE TABLE ${table}(local_id INTEGER,server_id INTEGER,sort_seq INTEGER,local_type INTEGER,real_sender_id INTEGER,create_time INTEGER,message_content TEXT)`)
  const insert = db.prepare('INSERT INTO ' + table + ' VALUES(?,?,0,?,1,?,?)')
  for (const row of rows) insert.run(row.local_id, row.server_id, row.local_type, row.create_time, row.message_content)
  db.close()
  for (const id of ['one', 'two']) {
    const db = new DatabaseSync(join(root, id + '.db'))
    db.exec('CREATE TABLE prepared_asset(md5 TEXT PRIMARY KEY,mime_type TEXT,content BLOB,variant TEXT)')
    const put = db.prepare('INSERT INTO prepared_asset VALUES(?,?,?,?)')
    put.run(hash(thumb), 'image/png', thumb, id === 'one' ? 'original' : 'thumbnail')
    if (id === 'one') {
      for (const blob of [bitmap, damaged, compressed]) put.run(hash(blob), 'image/bmp', blob, 'original')
      put.run(hash(empty), 'text/plain', empty, null)
    }
    db.close()
  }
  writeFileSync(manifest, JSON.stringify({version:1,sources:['messages','one','two'].map(id=>({
    id, platform:'wechat', role:id==='messages'?'message':'assets', path:id+'.db', account:owner
  }))}))
  const runtime = new McpRuntime({manifest,stateDir:join(root,'products')})
  t.after(async()=>{ await runtime.close(); rmSync(root,{recursive:true,force:true}) })
  const ids = rows.map(row => messageId(accountScope(owner), session, row))
  const original = await readMedia(runtime, ids[0], {representation:'file', quality:'original'})
  assert.equal(original.data.reason, 'original_not_available')
  assert.deepEqual(original.data.available_variants, ['thumbnail'])
  const meta = await readMedia(runtime, ids[1])
  assert.deepEqual([meta.data.source_width, meta.data.source_height], [2,1])
  const jpeg = await readMedia(runtime, ids[1], {representation:'image'})
  assert.equal(jpeg.content?.[0].mimeType, 'image/jpeg')
  const pixel = await sharp(Buffer.from(jpeg.content![0].data,'base64')).raw().toBuffer()
  assert.ok(pixel[0] > 230 && pixel[1] < 20 && pixel[2] < 20)
  const bmp = await readMedia(runtime, ids[1], {representation:'file', quality:'original'})
  assert.deepEqual(readFileSync(bmp.data.local_path as string), bitmap)
  assert.equal((await readMedia(runtime, ids[2])).data.availability, 'available')
  assert.equal((await readMedia(runtime, ids[2], {representation:'text'})).data.text, '')
  assert.equal((await readMedia(runtime, ids[3], {representation:'file'})).data.availability, 'decode_failed')
  assert.equal((await readMedia(runtime, ids[4], {representation:'image'})).data.availability, 'unsupported')
})

test('message digest attributes from prepared legacy elements remain usable without claiming an original', () => {
  const md5 = hash('content')
  const file = `<msg md5="${md5}"><appmsg><type>6</type><appattach></appattach></appmsg></msg>`
  assert.equal(attachmentMetadata(file, 'id', 'file').md5, md5)
  const image = attachmentMetadata(`<img origmd5="${md5}"/>`, 'id', 'image')
  assert.equal(image.original_md5, md5)
  assert.equal(image.md5, md5)
})

test('digest evidence requires structural elements and literal attributes outside comments, CDATA and value strings', () => {
  const fake = hash('fake'), actual = hash('actual')
  const rendering = `<img origmd5="${fake}" md5="${fake}"/>`
  const spoofed = `<msg><!-- ${rendering} --><title><![CDATA[${rendering}]]></title>
    <x><img origmd5="${fake}"/></x><img label='${rendering}' thumbmd5="${actual}"/></msg>`
  const image = attachmentMetadata(spoofed, 'id', 'image')
  assert.equal(image.thumbnail_md5, actual)
  assert.equal(image.md5, undefined)
  assert.equal(image.original_md5, undefined)
  const markup = `<md5>${fake}</md5><totallen>999</totallen>`
  const file = attachmentMetadata(`<msg><appmsg><title><![CDATA[${markup}]]></title>
    <appattach label="${markup}"><md5><![CDATA[${actual}]]></md5><!-- <length>9</length> -->
    <totallen>21</totallen></appattach></appmsg></msg>`, 'id', 'file')
  assert.deepEqual([file.md5, file.name, file.size], [actual, markup, 21])
  const mixed = attachmentMetadata(`<appmsg><title>x</title><appattach><md5>${actual}<tag/></md5></appattach></appmsg>`, 'id', 'file')
  assert.equal(mixed.md5, undefined)
  for (const unsafe of [
    `<msg><img origmd5="${actual}"/><img origmd5="${fake}"/></msg>`,
    `<img thumbmd5="${actual}"/><img origmd5="${fake}"/>`,
    `<!DOCTYPE msg [<!ENTITY value "${fake}">]><msg><img origmd5="${actual}"/></msg>`,
    `<img origmd5="${actual}" origmd5="${fake}"/>`,
    `<msg><img origmd5="${actual}"/><!--`,
  ]) {
    const data = attachmentMetadata(unsafe, 'id', 'image')
    assert.equal(data.original_md5, undefined)
    assert.ok(data.metadata_parse_status)
  }
})
