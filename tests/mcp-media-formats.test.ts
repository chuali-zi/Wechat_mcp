import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'
import { IMAGE_HEADER_LIMIT, inspectAssetFormat, readAssetText, refineVerifiedFileFormat, TEXT_BYTE_LIMIT } from '../mcp/media-formats'

test('trusted suffixes follow byte signatures even when both MIME and title disagree', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const detected = inspectAssetFormat(png, 'application/pdf', '../../alias.CMD', '.pdf')
  assert.equal(detected.detected_mime, 'image/png')
  assert.equal(detected.safe_extension, 'png')
  assert.deepEqual(detected.format_warnings.sort(), ['extension_mismatch', 'mime_mismatch'])
  assert.deepEqual(readAssetText(png, detected), { reason: 'unsupported_text_format' })
  assert.equal(inspectAssetFormat(Buffer.from('abc'), 'image/png', 'fake.png').safe_extension, 'bin')
  const upperBits = Buffer.from('GIF89a').map(b => b | 128)
  assert.equal(inspectAssetFormat(upperBits, 'image/gif').detected_mime, undefined)
})

test('ZIP magic alone proves a container and preserves composition warnings', () => {
  const zip = Buffer.from('504b0304', 'hex')
  const doc = inspectAssetFormat(zip, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'draft.docx')
  assert.equal(doc.effective_mime, 'application/zip')
  assert.equal(doc.safe_extension, 'zip')
  assert.deepEqual(doc.format_warnings, ['container_only'])
  assert.deepEqual(inspectAssetFormat(zip, 'application/x-zip-compressed', 'draft.zip').format_warnings, [])
  assert.equal(inspectAssetFormat(Buffer.from('%PDF-1.7'), 'application/octet-stream', 'report.PDF').safe_extension, 'pdf')
})

test('only allowlisted plain text uses local fatal UTF-8 with complete byte and code-point limits', () => {
  const text = Buffer.from('\ufeff你好\t🙂\r\n')
  const format = inspectAssetFormat(text, 'TEXT/PLAIN; charset=UTF-8', '../outside.cmd')
  assert.equal(format.safe_extension, 'txt')
  assert.deepEqual(format.format_warnings, ['extension_mismatch'])
  assert.deepEqual(readAssetText(text, format), { text: '你好\t🙂\r\n' })
  const malformedAtLimit = Buffer.concat([Buffer.alloc(IMAGE_HEADER_LIMIT - 1, 97), Buffer.from([0xe4])])
  const tentative = inspectAssetFormat(malformedAtLimit, 'text/plain')
  assert.equal(tentative.effective_mime, 'text/plain')
  assert.deepEqual(readAssetText(malformedAtLimit, tentative), { reason: 'invalid_utf8_or_binary' })
  const control = Buffer.from('good\u001bcontrol')
  assert.deepEqual(readAssetText(control, inspectAssetFormat(control, 'text/plain')), { reason: 'invalid_utf8_or_binary' })
  const html = Buffer.from('<script>example</script>')
  assert.deepEqual(readAssetText(html, inspectAssetFormat(html, 'text/html', 'misleading.txt')), { reason: 'unsupported_text_format' })
  const encoded = Buffer.from('🙂'.repeat(65_536))
  assert.equal(encoded.length, TEXT_BYTE_LIMIT)
  assert.ok('text' in readAssetText(encoded, format))
  assert.deepEqual(readAssetText(Buffer.concat([encoded, Buffer.from('!')]), format), { reason: 'text_exceeds_processing_limit' })
  assert.deepEqual(readAssetText(Buffer.alloc(65_537, 97), format), { reason: 'text_exceeds_processing_limit' })
})

function syntheticZip(entries: [string, string][]) {
  const local = [], central = []
  let offset = 0
  for (const [name, value] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(value), packed = deflateRawSync(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50)
    header.writeUInt16LE(8, 8)
    header.writeUInt32LE(crc32(data), 14)
    header.writeUInt32LE(packed.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(filename.length, 26)
    local.push(header, filename, packed)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50)
    record.writeUInt16LE(8, 10)
    header.copy(record, 16, 14, 26)
    record.writeUInt16LE(filename.length, 28)
    record.writeUInt32LE(offset, 42)
    central.push(record, filename)
    offset += header.length + filename.length + packed.length
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, directory, end])
}

test('verified Office export uses bounded package declarations and a consistent central directory', () => {
  const examples = [
    ['word/document.xml', 'wordprocessingml.document', 'docx'],
    ['xl/workbook.xml', 'spreadsheetml.sheet', 'xlsx'],
    ['ppt/presentation.xml', 'presentationml.presentation', 'pptx'],
  ]
  for (const [path, family, suffix] of examples) {
    const mime = 'application/vnd.openxmlformats-officedocument.' + family
    const manifest = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n' +
      '<Override ContentType="' + mime + '.main+xml" PartName="/' + path + '" /></Types>'
    const entries: [string, string][] = [['_rels/.rels', '<Relationships/>'], ['[Content_Types].xml', manifest], [path, '<document/>']]
    const bytes = syntheticZip(entries), headOnly = inspectAssetFormat(bytes, mime, 'report.' + suffix)
    const identify = (data: Buffer) => refineVerifiedFileFormat(data, headOnly, mime, 'report.' + suffix)
    assert.deepEqual(identify(bytes), { detected_mime: mime, effective_mime: mime, safe_extension: suffix, format_warnings: [] })
    assert.equal(identify(syntheticZip([...entries, ['p/vbaProject.bin', '']])).safe_extension, 'zip')
    assert.equal(identify(bytes.subarray(0, bytes.length - 3)).safe_extension, 'zip')
    const mismatch = Buffer.from(bytes)
    mismatch[30] ^= 0xff // local name no longer matches its directory entry
    assert.equal(identify(mismatch).safe_extension, 'zip')
    const oversizedManifest = syntheticZip([entries[0], [entries[1][0], manifest + ' '.repeat(300_000)], entries[2]])
    assert.equal(identify(oversizedManifest).safe_extension, 'zip')
    assert.equal(identify(syntheticZip([entries[0], [entries[1][0], '<!-- ' + manifest + ' -->'], entries[2]])).safe_extension, 'zip')
    assert.equal(identify(syntheticZip([entries[0], [entries[1][0], manifest.replace('.main+xml', '.template.main+xml')], entries[2]])).safe_extension, 'zip')
    const different = refineVerifiedFileFormat(bytes, headOnly, 'application/pdf', '../../switch.cmd')
    assert.deepEqual(different.format_warnings.sort(), ['extension_mismatch', 'mime_mismatch'])
  }
})

test('exact file export assigns text suffixes only after valid full bounded UTF-8', () => {
  const bytes = Buffer.concat([Buffer.alloc(IMAGE_HEADER_LIMIT, 97), Buffer.from([0xff])])
  const prefix = inspectAssetFormat(bytes, 'text/plain', 'filename.txt')
  assert.equal(prefix.safe_extension, 'txt')
  const checked = refineVerifiedFileFormat(bytes, prefix, 'text/plain', 'filename.txt')
  assert.equal(checked.safe_extension, 'bin')
  assert.equal(checked.effective_mime, 'application/octet-stream')
  assert.deepEqual(checked.format_warnings, ['invalid_utf8_or_binary'])
  const large = refineVerifiedFileFormat(Buffer.alloc(TEXT_BYTE_LIMIT + 1, 97), prefix, 'text/plain', 'filename.txt')
  assert.equal(large.safe_extension, 'bin')
  assert.deepEqual(large.format_warnings, ['text_encoding_unverified'])
})
