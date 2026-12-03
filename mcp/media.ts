import { createHash } from 'node:crypto'
import { closeSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { decodeMessageId } from '../shared/chat/ids'
import { normalizeMessage, type NormalizedMessage } from '../shared/chat/normalize'
import type { Catalog } from './prepared/catalog'
import { ensurePrivateDirectory } from './prepared/writes'
import { heicToJpeg, isHeic } from './lib/heicDecoder'

type Runtime = {
  catalog?: Catalog; accountId?: string; options?: { stateDir: string }
  ensureConnected(signal?: AbortSignal): Promise<{ accountId: string; accountScope: string }>
  call(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<any>
}
type Args = { representation?: 'metadata' | 'image' | 'text' | 'file'; quality?: 'preview' | 'original' }
type ImageBlock = { type: 'image'; data: string; mimeType: string }
type MediaResult = { data: Record<string, unknown>; content?: ImageBlock[] }
type Asset = { id: string; revision: string; md5: string; mime: string; size: number }
const maxBytes = 64 * 1024 * 1024
const maxPixels = 32_000_000
const suffixes: Record<string, string> = {
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp',
}

function fail(code: string): never { throw Object.assign(new Error(code), { code }) }
function cancelled(signal?: AbortSignal) { if (signal?.aborted) fail('CANCELLED') }
function assetFor(runtime: Pick<Runtime, 'catalog' | 'accountId'>, normalized: NormalizedMessage) {
  const { catalog } = runtime, md5 = normalized.attachment?.md5
  if (!catalog || !md5 || !/^[a-f0-9]{32}$/.test(md5)) return
  for (const src of catalog.list('wechat')) {
    if (src.role !== 'assets' || (src.account && src.account !== runtime.accountId)) continue
    try {
      if (!catalog.schema(src.id).profiles.includes('product.assets')) continue
      const revision = catalog.revision(src.id)
      const row = catalog.open(src.id).prepare(`SELECT length(content) n, substr(mime_type,1,127) mime
        FROM main.prepared_asset WHERE md5=? AND typeof(content)='blob' LIMIT 1`).get(md5)
      if (row) return { id: src.id, revision, md5, size: Number(row.n),
        mime: typeof row.mime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(row.mime) ? row.mime.toLowerCase() : 'application/octet-stream' }
    } catch {
      // Other authorized sources may contain the same asset. Catalog diagnostics identify unreadable files.
    }
  }
}
function bytesFor(catalog: Catalog, asset: Asset): Buffer | undefined {
  if (asset.size > maxBytes || asset.size < 0) return
  try {
    if (catalog.revision(asset.id) !== asset.revision) return
    const row = catalog.open(asset.id).prepare(`SELECT content FROM main.prepared_asset
      WHERE md5=? AND typeof(content)='blob' AND length(content)=? AND length(content)<=? LIMIT 1`).get(asset.md5, asset.size, maxBytes)
    if (!(row?.content instanceof Uint8Array) || catalog.revision(asset.id) !== asset.revision) return
    const bytes = Buffer.from(row.content.buffer, row.content.byteOffset, row.content.byteLength)
    return createHash('md5').update(bytes).digest('hex') === asset.md5 ? bytes : undefined
  } catch { return }
}

export async function resolveLocalAttachment(runtime: Pick<Runtime, 'catalog' | 'accountId'>,
  message: NormalizedMessage, signal?: AbortSignal) {
  cancelled(signal)
  const available = !!assetFor(runtime, message)
  return { available, variant: available ? 'standard' : 'unknown' }
}
function exportFile(runtime: Runtime, bytes: Buffer, mime: string) {
  if (!runtime.options?.stateDir || !runtime.catalog) fail('MEDIA_EXPORT_UNAVAILABLE')
  try {
    const root = resolve(runtime.options.stateDir, 'media-cache')
    runtime.catalog.assertOutsideSources(root)
    ensurePrivateDirectory(root)
    const destination = mkdtempSync(join(root, 'asset-'))
    // Never derive a path from a title, filename, MIME subtype or other message field.
    const target = join(destination, 'attachment.' + (suffixes[mime] || 'bin'))
    let created = false
    try {
      const fd = openSync(target, 'wx', 0o600)
      created = true
      try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
      return target
    } catch (error) {
      if (created) unlinkSync(target)
      rmdirSync(destination)
      throw error
    }
  } catch { return fail('MEDIA_EXPORT_UNAVAILABLE') }
}
function imageMime(bytes: Buffer) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg'
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.toString('ascii', 0, 2) === 'BM') return 'image/bmp'
  return isHeic(bytes) ? 'image/heic' : undefined
}
export async function readMedia(runtime: Runtime, messageId: string, args: Args = {}, signal?: AbortSignal): Promise<MediaResult> {
  cancelled(signal)
  const representation = args.representation || 'metadata'
  const connected = await runtime.ensureConnected(signal)
  const base = { message_id: messageId, representation, source: 'prepared_sqlite' }
  const unavailable = (kind: string, availability: string, reason: string) => ({ data: { ...base, kind, availability, reason } })
  let locator: ReturnType<typeof decodeMessageId>
  try { locator = decodeMessageId(messageId, connected.accountScope) }
  catch { return unavailable('other', 'unsupported', 'invalid_message_id') }
  const reply = await runtime.call('getMessageByLocator', { sessionId: locator.sessionId, locator: locator.locator }, signal)
  const row = reply?.message ?? reply?.row ?? reply?.data?.message ?? reply?.data?.row
  if (!row || reply?.success === false) return unavailable('other', 'unsupported', 'message_not_found')
  const message = normalizeMessage(row, { accountId: connected.accountId, accountScope: connected.accountScope, sessionId: locator.sessionId })
  const kind = message.type
  if (representation === 'text') return unavailable(kind, 'unsupported', kind === 'voice' ? 'no_verified_transcript_available' : 'no_verified_text_representation')
  if (kind !== 'image' && kind !== 'file') return unavailable(kind, 'unsupported', 'unsupported_format')
  cancelled(signal)
  const asset = assetFor(runtime, message)
  const metadata = { ...message.attachment, ...base, kind, downloaded: !!asset, availability: asset ? 'available' : 'not_downloaded',
    variant: asset ? 'standard' : 'unknown', ...(asset && { size: asset.size, mime_type: asset.mime }) }
  if (!asset) return { data: { ...metadata, reason: 'prepared_asset_missing' } }
  if (representation === 'metadata') return { data: { ...metadata, verification: 'indexed' } }
  if (kind === 'file' && representation !== 'file') return unavailable(kind, 'unsupported', 'unsupported_format')
  if (asset.size > maxBytes) return unavailable(kind, 'too_large', 'source_exceeds_processing_limit')
  let bytes = bytesFor(runtime.catalog!, asset)
  if (!bytes) return unavailable(kind, 'unavailable', 'asset_integrity_check_failed')
  if (kind === 'file') return { data: { ...metadata, verification: 'md5', local_path: exportFile(runtime, bytes, asset.mime) } }
  let mime = imageMime(bytes)
  if (!mime) return unavailable(kind, 'decode_failed', 'unsupported_image_data')
  let transformed = false
  if (mime === 'image/heic') {
    try { bytes = await heicToJpeg(bytes, { signal }); mime = 'image/jpeg'; transformed = true }
    catch { cancelled(signal); return unavailable(kind, 'decode_failed', 'heic_conversion_failed') }
  }
  const quality = args.quality || 'preview'
  let width: number, height: number
  try {
    const image = sharp(bytes, { limitInputPixels: maxPixels })
    const info = await image.metadata()
    width = info.width; height = info.height
    if (!width || !height || width * height > maxPixels) return unavailable(kind, 'too_large', 'image_exceeds_pixel_limit')
    if (representation === 'image' && quality === 'preview') {
      const output = await image.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true })
      bytes = output.data; width = output.info.width; height = output.info.height; mime = 'image/jpeg'; transformed = true
    }
  } catch { return unavailable(kind, 'decode_failed', 'image_decode_failed') }
  cancelled(signal)
  const data = { ...metadata, verification: 'md5', size: bytes.length, mime_type: mime, transformed, width, height }
  if (representation === 'file') return { data: { ...data, local_path: exportFile(runtime, bytes, mime) } }
  if (bytes.length > (quality === 'preview' ? 4 : 10) * 1024 * 1024) return unavailable(kind, 'too_large', 'image_exceeds_output_budget')
  return { data: { ...data, quality }, content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }] }
}
