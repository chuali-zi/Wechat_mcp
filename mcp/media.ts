import { closeSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import { decodeMessageId } from '../shared/chat/ids'
import { normalizeMessage, type NormalizedMessage } from '../shared/chat/normalize'
import type { Catalog } from './prepared/catalog'
import { ensurePrivateDirectory } from './prepared/writes'
import { heicToJpeg } from './lib/heicDecoder'
import { bitmapRGB, inspectBitmap, type Bitmap } from './lib/bmp'
import { assetLookup, maxAssetBytes, readAssetBytes } from './media-assets'
import { inspectAssetFormat, readAssetText, refineVerifiedFileFormat, IMAGE_HEADER_LIMIT, TEXT_BYTE_LIMIT } from './media-formats'

type Runtime = {
  catalog?: Catalog; accountId?: string; options?: { stateDir: string }
  ensureConnected(signal?: AbortSignal): Promise<{ accountId: string; accountScope: string }>
  call(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<any>
}
type Args = { representation?: 'metadata' | 'image' | 'text' | 'file'; quality?: 'preview' | 'original'; require_confirmed_original?: boolean }
type ImageBlock = { type: 'image'; data: string; mimeType: string }
type MediaResult = { data: Record<string, unknown>; content?: ImageBlock[]; discardExport?: () => void }
const maxPixels = 32_000_000
const previewLimit = 4 * 1024 * 1024
const inlineLimit = 10 * 1024 * 1024

function fail(code: string): never { throw Object.assign(new Error(code), { code }) }
function cancelled(signal?: AbortSignal) { if (signal?.aborted) fail('CANCELLED') }

export function createAttachmentResolver(runtime: Pick<Runtime, 'catalog' | 'accountId'>, signal?: AbortSignal) {
  const find = assetLookup(runtime)
  return (message: NormalizedMessage) => {
    cancelled(signal)
    const { asset, reason } = find(message.attachment)
    return { available: !!asset, variant: asset?.variant ?? 'unknown',
      availability: asset ? 'available' : reason === 'asset_source_unavailable' ? 'unavailable' : 'not_downloaded',
      verification: asset ? 'indexed' : 'none',
      ...(asset && { declared_mime_type: asset.mime, asset_size: asset.size }), ...(reason && { reason }) }
  }
}
export async function resolveLocalAttachment(runtime: Pick<Runtime, 'catalog' | 'accountId'>, message: NormalizedMessage, signal?: AbortSignal) {
  return createAttachmentResolver(runtime, signal)(message)
}
function exportFile(runtime: Runtime, bytes: Buffer, extension: string) {
  if (!runtime.options?.stateDir || !runtime.catalog) fail('MEDIA_EXPORT_UNAVAILABLE')
  try {
    const root = resolve(runtime.options.stateDir, 'media-cache')
    runtime.catalog.assertOutsideSources(root)
    ensurePrivateDirectory(root)
    const destination = mkdtempSync(join(root, 'asset-'))
    // The suffix exclusively comes from our format allowlist, never the filename or MIME subtype.
    const target = join(destination, 'attachment.' + extension)
    let created = false
    function discardExport() {
      if (created) {
        try { unlinkSync(target) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
        created = false
      }
      try { rmdirSync(destination) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    }
    try {
      const fd = openSync(target, 'wx', 0o600)
      created = true
      try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
      return { path: target, discardExport }
    } catch (error) { discardExport(); throw error }
  } catch { return fail('MEDIA_EXPORT_UNAVAILABLE') }
}

function imageReader(bytes: Buffer) {
  return sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning' })
}
async function dimensions(bytes: Buffer, sourceSize: number, mime?: string) {
  if (!mime?.startsWith('image/')) return {}
  try {
    const { width, height } = mime === 'image/bmp' ? inspectBitmap(bytes, sourceSize, maxPixels) : await imageReader(bytes).metadata()
    return { source_width: width, source_height: height }
  } catch { return {} }  // Partial headers need not contain enough data to establish dimensions.
}
export async function readMedia(runtime: Runtime, messageId: string, args: Args = {}, signal?: AbortSignal): Promise<MediaResult> {
  cancelled(signal)
  const representation = args.representation || 'metadata'
  const connected = await runtime.ensureConnected(signal)
  const base: Record<string, unknown> = { message_id: messageId, representation, source: 'prepared_sqlite' }
  const unavailable = (kind: string, availability: string, reason: string) => ({ data: { ...base, kind, availability, reason } })
  let locator: ReturnType<typeof decodeMessageId>
  try { locator = decodeMessageId(messageId, connected.accountScope) }
  catch { return unavailable('other', 'unsupported', 'invalid_message_id') }
  const reply = await runtime.call('getMessageByLocator', { sessionId: locator.sessionId, locator: locator.locator }, signal)
  const row = reply?.message ?? reply?.row ?? reply?.data?.message ?? reply?.data?.row
  if (!row || reply?.success === false) return unavailable('other', 'unsupported', 'message_not_found')
  const message = normalizeMessage(row, { accountId: connected.accountId, accountScope: connected.accountScope, sessionId: locator.sessionId })
  const kind = message.type
  const attachment = message.attachment
  Object.assign(base, attachment, { kind, message_record: true, chat_id: message.chat_id, sent_at: message.sent_at, sender_id: message.sender_id })
  for (const key of ['name', 'title', 'file_type']) {
    const value = base[key]
    if (typeof value === 'string' && value.length > 1024) {
      base[key] = value.slice(0, 1024)
      base[key + '_truncated'] = true
    }
  }
  if (kind !== 'image' && kind !== 'file') return unavailable(kind, 'unsupported', kind === 'voice' && representation === 'text' ? 'no_verified_transcript_available' : 'unsupported_format')
  cancelled(signal)
  if (args.require_confirmed_original && (args.quality === 'preview' || representation === 'text')) fail('INVALID_ARGUMENT')
  const quality = args.require_confirmed_original ? 'original' : args.quality || (representation === 'image' ? 'preview' : undefined)
  const { asset, reason, variants } = assetLookup(runtime)(attachment, quality)
  Object.assign(base, { available_variants: variants, downloaded: variants.length > 0,
    availability: 'available', variant: asset?.variant ?? 'unknown', original_confirmed: asset?.variant === 'original' })
  if (!asset) return unavailable(kind, reason === 'prepared_asset_missing' || reason === 'attachment_digest_missing'
    ? 'not_downloaded' : 'unavailable', reason!)
  if (args.require_confirmed_original && (kind !== 'image' || asset.variant !== 'original')) {
    return unavailable(kind, 'unavailable', 'original_not_confirmed')
  }
  Object.assign(base, { asset_size: asset.size, size: asset.size, asset_md5: asset.md5, declared_mime_type: asset.mime,
    mime_type: asset.mime, verification: 'indexed' })
  if (representation === 'text' && kind !== 'file') return unavailable(kind, 'unsupported', 'no_verified_text_representation')
  if (asset.size > maxAssetBytes) {
    if (representation === 'metadata') return { data: { ...base, processing_status: 'too_large', reason: 'source_exceeds_processing_limit' } }
    return unavailable(kind, 'too_large', 'source_exceeds_processing_limit')
  }
  if (representation === 'text' && asset.size > TEXT_BYTE_LIMIT) return unavailable(kind, 'too_large', 'text_exceeds_processing_limit')
  if (representation === 'image' && quality === 'original' && asset.size > inlineLimit) return unavailable(kind, 'too_large', 'image_exceeds_output_budget')

  let bytes: Buffer
  try { bytes = readAssetBytes(runtime.catalog!, asset, representation === 'metadata' ? IMAGE_HEADER_LIMIT : undefined) }
  catch (error) {
    const reason = (error as Error).message
    return unavailable(kind, 'unavailable', reason === 'asset_integrity_check_failed' || reason === 'asset_source_changed' ? reason : 'asset_source_unavailable')
  }
  cancelled(signal)
  const title = attachment?.name || attachment?.title
  let format = inspectAssetFormat(bytes, asset.mime, title, attachment?.file_type)
  if (representation === 'file' && kind === 'file') format = refineVerifiedFileFormat(bytes, format, asset.mime, title, attachment?.file_type)
  Object.assign(base, { mime_type: format.effective_mime, detected_mime_type: format.detected_mime ?? null, format_warnings: format.format_warnings })
  if (representation === 'metadata') {
    Object.assign(base, await dimensions(bytes, asset.size, format.detected_mime))
    return { data: base }
  }
  base.verification = 'md5'
  if (representation === 'text') {
    const read = readAssetText(bytes, format)
    if ('reason' in read) return unavailable(kind, read.reason === 'text_exceeds_processing_limit' ? 'too_large' : 'unsupported', read.reason)
    return { data: { ...base, text: read.text, text_complete: true } }
  }
  const exportResult = () => {
    cancelled(signal)
    const file = exportFile(runtime, bytes, format.safe_extension)
    return { data: { ...base, transformed: false, local_path: file.path }, discardExport: file.discardExport }
  }
  if (kind === 'file' && representation === 'file') return exportResult()
  const mime = format.detected_mime
  if (!mime?.startsWith('image/')) return unavailable(kind, 'unsupported', 'unsupported_image_format')
  let pixels = bytes
  let bitmap: Bitmap | undefined
  if (mime === 'image/heic') {
    try { pixels = await heicToJpeg(bytes, { signal }) }
    catch (error) {
      cancelled(signal)
      return (error as Error).message === 'IMAGE_PIXEL_LIMIT' ? unavailable(kind, 'too_large', 'image_exceeds_pixel_limit')
        : unavailable(kind, 'decode_failed', 'heic_conversion_failed')
    }
  }
  try {
    const preview = representation === 'image' && quality === 'preview'
    if (mime === 'image/bmp') bitmap = inspectBitmap(bytes, asset.size, maxPixels)
    const image = bitmap && preview ? sharp(bitmapRGB(bytes, bitmap), { raw: { width: bitmap.width, height: bitmap.height, channels: 3 } })
      : imageReader(pixels)
    const { width, height } = bitmap || await image.metadata()
    if (!width || !height || width * height > maxPixels) return unavailable(kind, 'too_large', 'image_exceeds_pixel_limit')
    Object.assign(base, { source_width: width, source_height: height, width, height })
    if (preview) {
      const result = await image.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true })
      cancelled(signal)
      if (result.data.length > previewLimit) return unavailable(kind, 'too_large', 'image_exceeds_output_budget')
      return { data: { ...base, quality, transformed: true, mime_type: 'image/jpeg', size: result.data.length, width: result.info.width, height: result.info.height },
        content: [{ type: 'image', mimeType: 'image/jpeg', data: result.data.toString('base64') }] }
    }
    // Metadata can succeed for an image with corrupted pixels. Decode its first frame before serving an original.
    if (mime !== 'image/heic' && !bitmap) await image.resize(1, 1, { fit: 'inside' }).raw().toBuffer()
  } catch (error) {
    cancelled(signal)
    const code = (error as Error).message
    if (code === 'unsupported_image_format') return unavailable(kind, 'unsupported', code)
    return /pixel limit/i.test(code) || code === 'image_exceeds_pixel_limit' ? unavailable(kind, 'too_large', 'image_exceeds_pixel_limit')
      : unavailable(kind, 'decode_failed', 'image_decode_failed')
  }
  cancelled(signal)
  if (representation === 'file') return exportResult()
  return { data: { ...base, quality, transformed: false }, content: [{ type: 'image', mimeType: mime, data: bytes.toString('base64') }] }
}
