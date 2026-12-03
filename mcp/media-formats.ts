import { isHeic } from './lib/heicDecoder'
import { inspectOfficePackage } from './ooxml-format'

export const IMAGE_HEADER_LIMIT = 64 * 1024
export const TEXT_BYTE_LIMIT = 256 * 1024
const maxTextCharacters = 65_536
const binary = 'application/octet-stream'

const extensions: Record<string, string[]> = {
  'image/jpeg': ['jpg', 'jpeg', 'jfif'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/bmp': ['bmp'],
  'image/heic': ['heic', 'heif'],
  'application/pdf': ['pdf'],
  'application/zip': ['zip'],
  'application/gzip': ['gz'],
  'application/x-7z-compressed': ['7z'],
  'application/vnd.rar': ['rar'],
  'text/plain': ['txt', 'log'],
  'text/markdown': ['md', 'markdown'],
  'text/csv': ['csv'],
  'text/tab-separated-values': ['tsv'],
  'application/json': ['json'],
  'application/x-ndjson': ['jsonl', 'ndjson'],
}
const textMimes = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'application/json', 'application/x-ndjson',
])
const zipDocuments: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation', epub: 'application/epub+zip',
}
const mimeByExtension = new Map(Object.entries(extensions).flatMap(([mime, exts]) =>
  exts.map(ext => [ext, mime] as const)))
const mimeAliases: Record<string, string> = {
  'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg', 'image/x-ms-bmp': 'image/bmp', 'image/heif': 'image/heic',
  'application/x-zip-compressed': 'application/zip', 'application/x-gzip': 'application/gzip',
  'application/x-rar-compressed': 'application/vnd.rar', 'text/x-markdown': 'text/markdown',
  'application/ndjson': 'application/x-ndjson',
}
const containerMimes = new Set(Object.values(zipDocuments))

function canonicalMime(mime: string) {
  const type = mime.split(';', 1)[0].trim().toLowerCase()
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)) return binary
  return mimeAliases[type] ?? type
}

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const rarSignature = Buffer.from('526172211a07', 'hex')
const sevenZipSignature = Buffer.from('377abcaf271c', 'hex')

function signature(head: Buffer): string | undefined {
  if (head.subarray(0, 8).equals(pngSignature)) return 'image/png'
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg'
  // latin1 preserves the high bit. Node's ascii decoder discards it.
  const tag = head.toString('latin1', 0, 12)
  if (tag.startsWith('GIF87a') || tag.startsWith('GIF89a')) return 'image/gif'
  if (tag.startsWith('RIFF') && tag.slice(8) === 'WEBP') return 'image/webp'
  if (tag.startsWith('BM') && head.length >= 14 && head.readUInt32LE(10) >= 14) return 'image/bmp'
  if (isHeic(head)) return 'image/heic'
  if (tag.startsWith('%PDF-')) return 'application/pdf'
  if (tag.startsWith('PK\x03\x04') || tag.startsWith('PK\x05\x06') || tag.startsWith('PK\x07\x08')) return 'application/zip'
  if (head[0] === 0x1f && head[1] === 0x8b && head[2] === 8) return 'application/gzip'
  if (head.subarray(0, 6).equals(sevenZipSignature)) return 'application/x-7z-compressed'
  if (head.subarray(0, 6).equals(rarSignature) && (head[6] === 0 || (head[6] === 1 && head[7] === 0))) return 'application/vnd.rar'
}

function decodeText(data: Buffer, prefix: boolean): string | undefined {
  try {
    const result = new TextDecoder('utf-8', { fatal: true }).decode(data, { stream: prefix })
    // Permit ordinary lines and tabs, reject NUL, escape sequences and binary controls.
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(result)) return result
  } catch { /* Ill-formed UTF-8 is not a verified text representation. */ }
}

export type AssetFormat = {
  detected_mime?: string
  effective_mime: string
  safe_extension: string
  format_warnings: string[]
}

/** Only binary signatures supply detected_mime. Labels on their own never assign an executable suffix. */
export function inspectAssetFormat(prefix: Buffer, declaredMime: string, title = '', fileExt = ''): AssetFormat {
  const head = prefix.subarray(0, IMAGE_HEADER_LIMIT)
  const declared = canonicalMime(declaredMime)
  const detected = signature(head)
  const named = /\.([a-z\d]{1,16})$/i.exec(title)?.[1]?.toLowerCase()
  const tagged = /^\.?([a-z\d]{1,16})$/i.exec(fileExt)?.[1]?.toLowerCase()
  const exts = new Set([named, tagged].filter((ext): ext is string => !!ext))
  const warnings = new Set<string>()
  let effective = detected ?? binary

  if (!detected) {
    const hinted = declared === binary ? mimeByExtension.get(named ?? tagged ?? '') : declared
    if (hinted && textMimes.has(hinted)) {
      if (decodeText(head, true) !== undefined) effective = hinted
      else warnings.add('invalid_text_prefix')
    } else if (Object.hasOwn(extensions, declared) || containerMimes.has(declared)) {
      warnings.add('signature_unrecognized')
    }
  }
  const zip = detected === 'application/zip'
  if (detected && declared !== binary && declared !== detected && !(zip && containerMimes.has(declared))) {
    warnings.add('mime_mismatch')
  }
  if (zip && (containerMimes.has(declared) || [...exts].some(ext => Object.hasOwn(zipDocuments, ext)))) {
    // ZIP magic does not distinguish a real Office document from a renamed arbitrary archive.
    warnings.add('container_only')
  }
  if (effective !== binary && [...exts].some(ext =>
    mimeByExtension.get(ext) !== effective && !(zip && Object.hasOwn(zipDocuments, ext)))) warnings.add('extension_mismatch')
  if (named && tagged && named !== tagged && mimeByExtension.get(named) !== mimeByExtension.get(tagged)) warnings.add('extension_mismatch')

  return {
    ...(detected && { detected_mime: detected }), effective_mime: effective,
    safe_extension: extensions[effective]?.[0] ?? 'bin', format_warnings: [...warnings],
  }
}

export function readAssetText(bytes: Buffer, format: AssetFormat):
  { text: string } | { reason: 'unsupported_text_format' | 'text_exceeds_processing_limit' | 'invalid_utf8_or_binary' } {
  if (format.format_warnings.includes('invalid_text_prefix')) return { reason: 'invalid_utf8_or_binary' }
  if (!textMimes.has(format.effective_mime)) return { reason: 'unsupported_text_format' }
  if (bytes.length > TEXT_BYTE_LIMIT) return { reason: 'text_exceeds_processing_limit' }
  const text = decodeText(bytes, false)
  if (text === undefined) return { reason: 'invalid_utf8_or_binary' }
  if (text.length > maxTextCharacters) {
    let count = 0
    for (const _ of text) if (++count > maxTextCharacters) return { reason: 'text_exceeds_processing_limit' }
  }
  return { text }
}

/** Called on digest-verified full bytes for file export; metadata-only lookup needs no ZIP inflation. */
export function refineVerifiedFileFormat(bytes: Buffer, format: AssetFormat, declaredMime: string, title = '', fileExt = ''): AssetFormat {
  if (textMimes.has(format.effective_mime)) {
    const incomplete = bytes.length > TEXT_BYTE_LIMIT
    if (incomplete || decodeText(bytes, false) === undefined) {
      return { effective_mime: binary, safe_extension: 'bin', format_warnings: [...format.format_warnings,
        incomplete ? 'text_encoding_unverified' : 'invalid_utf8_or_binary'] }
    }
    return format
  }
  if (format.detected_mime !== 'application/zip') return format
  const office = inspectOfficePackage(bytes)
  if (!office) return format
  const declared = canonicalMime(declaredMime)
  const named = /\.([a-z\d]{1,16})$/i.exec(title)?.[1]?.toLowerCase()
  const tagged = /^\.?([a-z\d]{1,16})$/i.exec(fileExt)?.[1]?.toLowerCase()
  const warnings: string[] = []
  if (declared !== binary && declared !== 'application/zip' && declared !== office.type) warnings.push('mime_mismatch')
  if ([named, tagged].some(ext => ext && ext !== office.suffix && ext !== 'zip')) warnings.push('extension_mismatch')
  return { detected_mime: office.type, effective_mime: office.type, safe_extension: office.suffix, format_warnings: warnings }
}
