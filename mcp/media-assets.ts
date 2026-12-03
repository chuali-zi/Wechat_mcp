import { createHash } from 'node:crypto'
import type { StatementSync } from 'node:sqlite'
import type { Attachment } from '../shared/chat/attachment'
import type { Catalog } from './prepared/catalog'

export type Variant = 'original' | 'standard' | 'thumbnail' | 'unknown'
type Metadata = { md5: string; size: number; mime: string; variant: Variant }
export type Asset = Metadata & { sourceId: string; revision: string }
type Lookup = { revision: string; stmt: StatementSync; cache: Map<string, Metadata | null> }
type Runtime = { catalog?: Catalog; accountId?: string }
const catalogs = new WeakMap<Catalog, { generation: number; lookups: Map<string, Lookup> }>()
export const maxAssetBytes = 64 * 1024 * 1024

function openLookup(catalog: Catalog, id: string, lookups: Map<string, Lookup>) {
  const revision = catalog.revision(id)
  const old = lookups.get(id)
  if (old?.revision === revision) return old
  lookups.delete(id)
  const schema = catalog.schema(id)
  if (!schema.profiles.includes('product.assets')) throw new Error('ASSET_SCHEMA_UNSUPPORTED')
  const table = schema.tables.find(t => t.name.toLowerCase() === 'prepared_asset')!
  const variant = table.columns.some(c => c.name.toLowerCase() === 'variant') ? 'substr(variant,1,32)' : 'NULL'
  const stmt = catalog.open(id).prepare(`SELECT length(content) n, typeof(content) content_type,
    substr(mime_type,1,128) mime, ${variant} variant FROM main.prepared_asset WHERE md5 IN (?,?) LIMIT 2`)
  const lookup: Lookup = { revision, stmt, cache: new Map() }
  lookups.set(id, lookup)
  return lookup
}

function lookupHash(source: Lookup, hash: string): Metadata | null {
  if (source.cache.has(hash)) return source.cache.get(hash)!
  const rows = source.stmt.all(hash, hash.toUpperCase())
  const row = rows[0]
  if (rows.length > 1 || (row && row.content_type !== 'blob')) throw new Error('ASSET_RECORD_INVALID')
  const mime = typeof row?.mime === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(row.mime)
    ? row.mime.toLowerCase() : 'application/octet-stream'
  const rawVariant = row?.variant
  const variant: Variant = rawVariant == null || rawVariant === 'standard' ? 'standard'
    : rawVariant === 'thumbnail' || rawVariant === 'original' ? rawVariant : 'unknown'
  const found = row ? { md5: hash, mime, size: Number(row.n), variant } : null
  // Only declarations (including misses) are kept. Each statement/cache belongs to one pinned grant and revision.
  if (source.cache.size >= 2048) source.cache.delete(source.cache.keys().next().value!)
  source.cache.set(hash, found)
  return found
}

export function assetLookup(runtime: Runtime) {
  const catalog = runtime.catalog
  const sources: { id: string; lookup: Lookup }[] = []
  let incomplete = false
  if (catalog) {
    const generation = catalog.manifestGeneration('wechat')
    let cached = catalogs.get(catalog)
    if (!cached || cached.generation !== generation) {
      cached = { generation, lookups: new Map() }
      catalogs.set(catalog, cached)
    }
    for (const src of catalog.list('wechat')) {
      if (src.role !== 'assets' || (src.account && src.account !== runtime.accountId)) continue
      try { sources.push({ id: src.id, lookup: openLookup(catalog, src.id, cached.lookups) }) }
      catch { incomplete = true }
    }
  }
  return (attachment?: Attachment | null, quality?: 'original' | 'preview') => {
    let unreadable = incomplete
    const candidates: Asset[] = []
    const references = new Map<string, Variant>()
    if (attachment?.md5) references.set(attachment.md5, 'standard')
    if (attachment?.original_md5) references.set(attachment.original_md5, 'original')
    if (attachment?.thumbnail_md5) references.set(attachment.thumbnail_md5, 'thumbnail')
    for (const [md5, reference] of references) {
      const matches: Asset[] = []
      for (const { id, lookup } of sources) {
        try {
          const record = lookupHash(lookup, md5)
          if (!record) continue
          // Thumbnail evidence always wins, including contradictory declarations.
          const variant = reference === 'thumbnail' || record.variant === 'thumbnail' ? 'thumbnail'
            : reference === 'original' ? 'original' : record.variant
          matches.push({ ...record, sourceId: id, revision: lookup.revision, variant })
        } catch { unreadable = true }
      }
      // Two grants may describe the same bytes differently. Never promote a known thumbnail to an original.
      if (matches.some(item => item.variant === 'thumbnail')) {
        for (const item of matches) item.variant = 'thumbnail'
      }
      candidates.push(...matches)
    }
    const order: Variant[] = quality === 'preview' ? ['thumbnail', 'standard', 'original', 'unknown']
      : quality === 'original' ? (attachment?.original_md5 ? ['original'] : ['original', 'standard'])
      : ['original', 'standard', 'thumbnail', 'unknown']
    const asset = order.map(variant => candidates.find(c => c.variant === variant)).find(Boolean)
    const reason = asset ? undefined : !references.size ? 'attachment_digest_missing' : unreadable ? 'asset_source_unavailable'
      : candidates.length ? 'original_not_available' : 'prepared_asset_missing'
    return { asset, reason, variants: [...new Set(candidates.map(c => c.variant))] }
  }
}

/** SQLite's substr may materialize its input internally. Gate every query on SQLite's cheap BLOB length first. */
export function readAssetBytes(catalog: Catalog, asset: Asset, prefixLength?: number): Buffer {
  if (asset.size < 0 || asset.size > maxAssetBytes) throw new Error('asset_too_large')
  if (catalog.revision(asset.sourceId) !== asset.revision) throw new Error('asset_source_changed')
  const prefix = prefixLength !== undefined
  const column = prefix ? 'substr(content,1,?)' : 'content'
  const stmt = catalog.open(asset.sourceId).prepare(`SELECT ${column} b FROM main.prepared_asset
    WHERE md5 IN (?,?) AND typeof(content)='blob' AND length(content)=? AND length(content)<=? LIMIT 1`)
  const params = [asset.md5, asset.md5.toUpperCase(), asset.size, maxAssetBytes]
  const row = stmt.get(...(prefix ? [prefixLength!, ...params] : params))
  if (catalog.revision(asset.sourceId) !== asset.revision || !row) throw new Error('asset_source_changed')
  // SQLite returns NULL for substr() on a zero-length BLOB.
  if (prefix && asset.size === 0 && row.b === null) return Buffer.alloc(0)
  if (!(row.b instanceof Uint8Array)) throw new Error('asset_source_changed')
  const bytes = Buffer.from(row.b.buffer, row.b.byteOffset, row.b.byteLength)
  if (!prefix && createHash('md5').update(bytes).digest('hex') !== asset.md5) throw new Error('asset_integrity_check_failed')
  return bytes
}
