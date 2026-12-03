import { crc32, inflateRawSync } from 'node:zlib'

const parts = new Map([
  ['word/document.xml', { suffix: 'docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
  ['xl/workbook.xml', { suffix: 'xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
  ['ppt/presentation.xml', { suffix: 'pptx', type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }],
])
const contentTypes = '[Content_Types].xml'
const rootRelationships = '_rels/.rels'
const maxManifestBytes = 256 * 1024

type Entry = { start: number; size: number; packed: number; method: number; crc: number }

function directoryEnd(bytes: Buffer) {
  const earliest = Math.max(0, bytes.length - 22 - 65_535)
  for (let offset = bytes.length - 22; offset >= earliest; offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) return offset
  }
}

/** Read directory metadata only. Skip ambiguous, encrypted, huge, split or ZIP64 packages. */
function packageEntries(bytes: Buffer) {
  const end = directoryEnd(bytes)
  if (end === undefined || bytes.readUInt32LE(end + 4) !== 0) return
  const count = bytes.readUInt16LE(end + 10), size = bytes.readUInt32LE(end + 12), start = bytes.readUInt32LE(end + 16)
  if (count < 3 || count > 4096 || count !== bytes.readUInt16LE(end + 8) || size > 1024 * 1024 || start + size !== end) return

  const relevant = new Map<string, Entry>()
  let offset = start
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10)
    const nameLength = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32)
    const next = offset + 46 + nameLength + extra + comment
    if ((flags & 1) || bytes.readUInt16LE(offset + 34) !== 0 || nameLength > 4096 || next > end) return
    const filename = bytes.subarray(offset + 46, offset + 46 + nameLength)
    const name = filename.toString('latin1')
    if (/vbaproject\.bin$/i.test(name)) return
    if (parts.has(name) || name === contentTypes || name === rootRelationships) {
      const local = bytes.readUInt32LE(offset + 42), packed = bytes.readUInt32LE(offset + 20)
      if (relevant.has(name) || local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 ||
          bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method ||
          bytes.readUInt16LE(local + 26) !== nameLength) return
      const dataStart = local + 30 + nameLength + bytes.readUInt16LE(local + 28)
      if (dataStart + packed > start || !bytes.subarray(local + 30, local + 30 + nameLength).equals(filename)) return
      relevant.set(name, { start: dataStart, packed, size: bytes.readUInt32LE(offset + 24), method, crc: bytes.readUInt32LE(offset + 16) })
    }
    offset = next
  }
  if (offset === end && relevant.size === 3 && relevant.has(rootRelationships) && relevant.has(contentTypes)) return relevant
}

function manifestXml(bytes: Buffer, entry: Entry) {
  if (!entry.size || entry.size > maxManifestBytes || entry.packed > maxManifestBytes || ![0, 8].includes(entry.method)) return
  const packed = bytes.subarray(entry.start, entry.start + entry.packed)
  try {
    const data = entry.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: entry.size })
    if (data.length !== entry.size || crc32(data) !== entry.crc) return
    return new TextDecoder('utf-8', { fatal: true }).decode(data).trim()
  } catch { return }
}

/** Accept the common unprefixed OPC manifest subset; unsupported XML falls back to ZIP. */
function declaresMainPart(xml: string, path: string, mime: string) {
  const root = /^(?:<\?xml\s+[^<>?]{1,200}\?>\s*)?<Types\s+xmlns=(["'])http:\/\/schemas\.openxmlformats\.org\/package\/2006\/content-types\1\s*>\s*/
  const header = root.exec(xml)
  if (!header) return false
  const elements = /<(Default|Override)\s+([^<>]{1,2048}?)\s*\/>\s*/gy
  let offset = header[0].length, matches = 0
  elements.lastIndex = offset
  for (let element = elements.exec(xml); element; element = elements.exec(xml)) {
    const attrs = new Map<string, string>()
    const values = /([A-Za-z]+)\s*=\s*(["'])([^"'&<>]*)\2(?:\s+|$)/gy
    let consumed = 0
    for (let attr = values.exec(element[2]); attr; attr = values.exec(element[2])) {
      if (attrs.has(attr[1])) return false
      attrs.set(attr[1], attr[3])
      consumed = values.lastIndex
    }
    if (consumed !== element[2].length || /macroenabled|vbaproject/i.test(attrs.get('ContentType') ?? '')) return false
    if (element[1] === 'Override' && attrs.get('PartName') === '/' + path) {
      if (attrs.get('ContentType') !== mime + '.main+xml') return false
      matches++
    }
    offset = elements.lastIndex
  }
  return matches === 1 && xml.slice(offset) === '</Types>'
}

export function inspectOfficePackage(bytes: Buffer) {
  const entries = packageEntries(bytes)
  if (!entries) return
  const manifest = manifestXml(bytes, entries.get(contentTypes)!)
  if (!manifest) return
  for (const [path, format] of parts) {
    if (entries.has(path) && declaresMainPart(manifest, path, format.type)) return format
  }
}
