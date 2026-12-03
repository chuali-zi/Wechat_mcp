import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { constants, DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export type Platform = 'wechat' | 'qq'
export interface Source {
  id: string
  platform: Platform
  role?: string
  account?: string
  chat_names?: Readonly<Record<string, string>>
}

type Code = 'MANIFEST_INVALID' | 'SOURCE_UNKNOWN' | 'SOURCE_INVALID' | 'SOURCE_UNAVAILABLE' | 'SOURCE_NOT_PREPARED' | 'STATE_OVERLAPS_SOURCE' | 'INVALID_ARGUMENT' | 'CURSOR_STALE'

export class CatalogError extends Error {
  readonly code: Code
  constructor(code: Code, sourceId?: string) {
    super(sourceId ? `${code} (${sourceId})` : code)
    this.code = code
  }
}

const alias = /^[a-z0-9][a-z0-9._-]{0,63}$/i
function localPath(p: unknown): p is string {
  if (typeof p !== 'string' || !p.trim() || /[\u0000-\u001f]/.test(p) || /^[/\\]{2}/.test(p)) return false
  if (/^[a-z]:[/\\]/i.test(p)) return process.platform === 'win32'
  return !/^[a-z][a-z0-9+.-]*:/i.test(p)
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = (): never => { throw new CatalogError('MANIFEST_INVALID') }

// Resolve existing ancestors as well as final files so a future file cannot silently
// redirect through a changed symlink. Missing entries are reported per source.
function canonical(p: string): string {
  try { return realpathSync.native(p) } catch (error) {
    const parent = path.dirname(p)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === p) throw error
    return path.join(canonical(parent), path.basename(p))
  }
}

function describe(row: unknown): Source {
  if (!object(row) || typeof row.id !== 'string' || !alias.test(row.id)
    || !['wechat', 'qq'].includes(String(row.platform)) || !localPath(row.path)) return invalid()
  const item: Source = { id: row.id, platform: row.platform as Platform }
  for (const prop of ['role', 'account'] as const) {
    if (row[prop] !== undefined) {
      if (typeof row[prop] !== 'string' || !alias.test(row[prop])) return invalid()
      item[prop] = row[prop]
    }
  }
  if (row.chat_names !== undefined) {
    if (item.platform !== 'qq' || !object(row.chat_names)) return invalid()
    const names: Record<string, string> = Object.create(null)
    for (const [key, value] of Object.entries(row.chat_names)) {
      const match = /^qq:([\w.-]{1,64}):(private|group):(?:[1-9]\d{0,63}|u_[\w-]{1,128})$/.exec(key)
      if (!match || match[1] !== (item.account || item.id) || typeof value !== 'string' || value.length > 512) return invalid()
      names[key] = value
    }
    item.chat_names = Object.freeze(names)
  }
  return Object.freeze(item)
}

interface Entry { info: Source; file: string; generation: number; db?: DatabaseSync; stamp?: string; schema?: Inventory }
function closeEntry(entry: Entry) {
  if (entry.stamp !== undefined) entry.generation++
  entry.db?.close()
  entry.db = undefined
  entry.schema = undefined
  entry.stamp = undefined
}

const inspectedPragmas = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list'])
const scalarPragmas = new Set(['user_version', 'application_id', 'schema_version', 'data_version', 'query_only', 'trusted_schema'])
const readActions = new Set([constants.SQLITE_READ, constants.SQLITE_SELECT, constants.SQLITE_TRANSACTION,
  constants.SQLITE_SAVEPOINT, constants.SQLITE_RECURSIVE])

function connect(entry: Entry): DatabaseSync {
  const url = pathToFileURL(entry.file)
  url.searchParams.set('mode', 'ro')
  url.searchParams.set('immutable', '1')
  const db = new DatabaseSync(url.href, { readOnly: true, allowExtension: false, enableDoubleQuotedStringLiterals: false })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY')
    db.prepare('SELECT rootpage FROM main.sqlite_schema LIMIT 1').get()
    db.setAuthorizer((action, name, arg) => {
      if (readActions.has(action)) return constants.SQLITE_OK
      if (action === constants.SQLITE_FUNCTION && arg !== 'load_extension') return constants.SQLITE_OK
      if (action === constants.SQLITE_PRAGMA && name &&
        (inspectedPragmas.has(name) || (name === 'quick_check' && arg === '1') || (scalarPragmas.has(name) && arg === null))) return constants.SQLITE_OK
      return constants.SQLITE_DENY
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function stamp(entry: Entry): string {
  const file = entry.file
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!info) throw new CatalogError('SOURCE_UNAVAILABLE', entry.info.id)
  if (!info.isFile() || canonical(file) !== file) throw new CatalogError('SOURCE_NOT_PREPARED', entry.info.id)
  if (info.size < 100n) throw new CatalogError('SOURCE_INVALID', entry.info.id)
  // A single immutable main file must be a complete snapshot. Never replay or discard pending writes.
  for (const suffix of ['-wal', '-journal']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new CatalogError('SOURCE_NOT_PREPARED', entry.info.id)
  }
  return createHash('sha256').update([info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')).digest('hex')
}

export class Catalog {
  private readonly entries = new Map<string, Entry>()
  private readonly manifest?: string

  constructor(manifestPath?: string) {
    if (manifestPath === undefined) return
    try {
      if (!localPath(manifestPath)) return invalid()
      this.manifest = canonical(path.resolve(manifestPath))
      if (!localPath(this.manifest)) return invalid()
      const info = statSync(this.manifest)
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return invalid()
      const manifest: unknown = JSON.parse(readFileSync(this.manifest, 'utf8').replace(/^\uFEFF/, ''))
      if (!object(manifest) || manifest.version !== 1 || !Array.isArray(manifest.sources) || manifest.sources.length > 4096) return invalid()
      const files = new Set<string>()
      for (const row of manifest.sources) {
        const info = describe(row)
        const file = canonical(path.resolve(path.dirname(this.manifest), row.path))
        const key = process.platform === 'win32' ? file.toLowerCase() : file
        if (!localPath(file) || files.has(key) || !path.relative(this.manifest, file) || this.entries.has(info.id)) return invalid()
        files.add(key)
        this.entries.set(info.id, { info, file, generation: 0 })
      }
    } catch { throw new CatalogError('MANIFEST_INVALID') }
  }

  list(platform?: Platform): Source[] {
    return Array.from(this.entries.values(), entry => entry.info).filter(item => !platform || item.platform === platform)
  }

  private checked(id: string): Entry {
    const entry = this.entries.get(id)
    if (!entry) throw new CatalogError('SOURCE_UNKNOWN') // The caller may supply a private path as an invalid ID.
    try {
      const next = stamp(entry)
      if (entry.stamp !== next) {
        closeEntry(entry)
        entry.stamp = next
      }
      return entry
    } catch (error) {
      closeEntry(entry)
      if (error instanceof CatalogError) throw error
      throw new CatalogError('SOURCE_UNAVAILABLE', id)
    }
  }

  revision(id: string): string {
    const entry = this.checked(id)
    // A temporary disappearance or sidecar can close a handle even if the same
    // unchanged file is restored. Give downstream statement caches a new key.
    return entry.stamp! + '.' + entry.generation
  }

  open(id: string): DatabaseSync {
    const entry = this.checked(id)
    if (entry.db) return entry.db
    try {
      const before = entry.stamp
      entry.db = connect(entry)
      if (stamp(entry) !== before) throw new CatalogError('SOURCE_NOT_PREPARED', id)
      return entry.db
    } catch (error) {
      if (entry.db) closeEntry(entry)
      if (error instanceof CatalogError) throw error
      throw new CatalogError('SOURCE_INVALID', id)
    }
  }

  schema(id: string): Inventory {
    const entry = this.checked(id)
    if (entry.schema) return entry.schema
    try {
      const revision = entry.stamp! + '.' + entry.generation
      const schema = inspect(this.open(id), entry.info, revision)
      if (this.revision(id) !== revision) throw new CatalogError('SOURCE_NOT_PREPARED', id)
      return entry.schema = schema
    } catch (error) {
      if (error instanceof CatalogError) throw error
      throw new CatalogError('SOURCE_INVALID', id)
    }
  }

  schemaPage(id: string, args: { table_prefix?: string; limit?: number; offset?: number; revision?: string } = {}) {
    const { limit = 25, offset = 0, table_prefix = '' } = args
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 ||
      typeof table_prefix !== 'string' || table_prefix.length > 512 || (args.revision !== undefined &&
        (typeof args.revision !== 'string' || args.revision.length > 128))) throw new CatalogError('INVALID_ARGUMENT')
    const { tables: all, relations: links, ...header } = this.schema(id)
    if (args.revision !== undefined && args.revision !== header.revision) throw new CatalogError('CURSOR_STALE', id)
    const prefix = table_prefix.toLowerCase()
    const matches = prefix ? all.filter(t => t.name.toLowerCase().startsWith(prefix)) : all
    const tables = matches.slice(offset, offset + limit)
    const names = new Set(tables.map(t => t.name))
    const relations = links.filter(link => names.has(link.fromTable))
    const end = offset + tables.length
    return { ...header, tables, relations, relation_scope: 'outgoing_from_page_tables' as const,
      total_tables: all.length, matched_tables: matches.length, offset, limit, next_offset: end < matches.length ? end : null }
  }

  diagnostics(verifyIntegrity = false) {
    return { sources: this.list().map(({ id, platform }) => {
      try {
        const { status, profiles, userVersion, applicationId, tables, revision } = this.schema(id)
        if (verifyIntegrity) {
          const rows = this.open(id).prepare('PRAGMA main.quick_check(1)').all()
          if (this.revision(id) !== revision) throw new CatalogError('SOURCE_NOT_PREPARED', id)
          if (rows.length !== 1 || rows[0].quick_check !== 'ok') throw new CatalogError('SOURCE_INVALID', id)
        }
        return { id, platform, status, profiles, userVersion, applicationId, tableCount: tables.length,
          incompleteTables: tables.filter(t => t.metadataStatus === 'unavailable').length,
          integrity: verifyIntegrity ? 'ok' : 'unchecked' }
      } catch (error) {
        return { id, platform, status: 'unavailable' as const, code: error instanceof CatalogError ? error.code : 'SOURCE_INVALID' }
      }
    }) }
  }

  assertOutsideSources(dir: string): void {
    try {
      const root = canonical(path.resolve(dir))
      const paths = [...Array.from(this.entries.values(), item => item.file), ...(this.manifest ? [this.manifest] : [])]
      for (const file of paths) {
        const relative = path.relative(root, file)
        if (relative === '' || !(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
          throw new Error()
        }
      }
    } catch { throw new CatalogError('STATE_OVERLAPS_SOURCE') }
  }

  close(): void { for (const entry of this.entries.values()) closeEntry(entry) }
}

function pragmas(db: DatabaseSync, pragma: string, name?: string) {
  // Only internal constant pragma names enter this helper. SQLite identifiers
  // come from the database itself; encode them as quoted string arguments.
  const arg = name === undefined ? '' : `('${name.replaceAll("'", "''")}')`
  return db.prepare(`PRAGMA main.${pragma}${arg}`).all()
}

function inspectTable(db: DatabaseSync, name: string, type: string, strict: boolean, withoutRowid: boolean) {
  const columns = pragmas(db, 'table_xinfo', name).map(r => ({
    cid: Number(r.cid), name: String(r.name), type: String(r.type), pk: Number(r.pk),
    notNull: !!r.notnull, hidden: Number(r.hidden), hasDefault: r.dflt_value !== null
  }))
  const indexes = pragmas(db, 'index_list', name).map(r => ({
    name: String(r.name), unique: !!r.unique, origin: String(r.origin), partial: !!r.partial,
    columns: pragmas(db, 'index_xinfo', String(r.name)).map(c => ({
      position: Number(c.seqno), cid: Number(c.cid), name: c.name === null ? null : String(c.name),
      descending: !!c.desc, collation: c.coll === null ? null : String(c.coll), key: !!c.key
    }))
  }))
  const foreignKeys = pragmas(db, 'foreign_key_list', name).map(r => ({
    id: Number(r.id), sequence: Number(r.seq), table: String(r.table), from: String(r.from),
    to: r.to === null ? null : String(r.to), onUpdate: String(r.on_update), onDelete: String(r.on_delete), match: String(r.match)
  }))
  return { name, type, strict, withoutRowid, metadataStatus: 'complete' as const, columns, indexes, foreignKeys }
}

type Table = Pick<ReturnType<typeof inspectTable>, 'name' | 'columns'>
type Relation = { evidence: 'declared' | 'reader-source'; fromTable: string; fromColumn: string; toTable: string; toColumn: string | null }

function inspect(db: DatabaseSync, source: Source, revision: string) {
  const tables = pragmas(db, 'table_list')
    .filter(row => row.schema === 'main' && !String(row.name).startsWith('sqlite_'))
    .map(row => {
      const name = String(row.name), type = String(row.type), strict = !!row.strict, withoutRowid = !!row.wr
      try { return inspectTable(db, name, type, strict, withoutRowid) } catch (error) {
        // A snapshot can contain a view with a missing dependency or an unknown
        // virtual-table module. Retain its name and the rest of the inventory.
        if ((error as {errcode?: number}).errcode !== 1 || !['virtual', 'view'].includes(type)) throw error
        return { name, type, strict, withoutRowid, metadataStatus: 'unavailable' as const, columns: [], indexes: [], foreignKeys: [] }
      }
    })
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const byName = new Map(tables.filter(t => t.type === 'table').map(t => [t.name.toLowerCase(), t]))
  const has = (t: Table | undefined, ...cols: string[]) => !!t && cols.every(c => t.columns.some(col => col.name.toLowerCase() === c))
  const profiles = new Set<string>()
  const relations: Relation[] = tables.flatMap(t => t.foreignKeys.map(k => ({
    evidence: 'declared' as const, fromTable: t.name, fromColumn: k.from, toTable: k.table, toColumn: k.to
  })))
  const link = (from: Table, col: string, to: Table, target: string) => relations.push({
    evidence: 'reader-source', fromTable: from.name, fromColumn: col, toTable: to.name, toColumn: target
  })
  if (source.platform === 'wechat') {
    const mapping = byName.get('name2id')
    if (has(byName.get('contact'), 'username')) profiles.add('wechat.contacts')
    if (has(byName.get('sessiontable'), 'username', 'last_timestamp')) profiles.add('wechat.sessions')
    if (has(mapping, 'user_name')) {
      for (const table of tables) {
        if (table.type === 'table' && /^Msg_[0-9a-f]{32}$/i.test(table.name) && has(table, 'local_id', 'local_type', 'create_time', 'message_content', 'real_sender_id')) {
          profiles.add('wechat.messages')
          link(table, 'real_sender_id', mapping!, 'rowid')
        }
      }
    }
    const member = byName.get('chatroom_member'), room = byName.get('chat_room')
    if (has(member, 'room_id', 'member_id') && has(room, 'id', 'username', 'ext_buffer') && has(mapping, 'username')) {
      profiles.add('wechat.members')
      link(member!, 'room_id', room!, 'id')
      link(member!, 'member_id', mapping!, 'rowid')
    }
    const image = byName.get('image_hardlink_info_v4'), dirs = byName.get('dir2id')
    if (has(image, 'file_name', 'type', 'dir1', 'dir2', 'md5', 'modify_time') && has(dirs, 'username')) {
      profiles.add('wechat.hardlink-metadata')
      for (const col of ['dir1', 'dir2']) link(image!, col, dirs!, 'rowid')
    }
    if (source.role === 'assets' && has(byName.get('prepared_asset'), 'md5', 'mime_type', 'content')) profiles.add('product.assets')
  } else {
    for (const name of ['c2c_msg_table', 'group_msg_table']) {
      if (has(byName.get(name), '40001', '40030', '40033', '40050', '40013', '40800')) profiles.add('qq.messages')
    }
    for (const name of ['group_list', 'group_detail_info_ver1']) {
      if (has(byName.get(name), '60001') || has(byName.get(name), 'group_id') || has(byName.get(name), 'group_code')) profiles.add('qq.groups')
    }
    if (has(byName.get('profile_info_v6'), '1002')) profiles.add('qq.profiles')
  }
  return {
    id: source.id, platform: source.platform, revision, status: profiles.size ? 'recognized' as const : 'unknown_schema' as const,
    userVersion: Number(pragmas(db, 'user_version')[0].user_version),
    applicationId: Number(pragmas(db, 'application_id')[0].application_id),
    profiles: [...profiles], tables, relations
  }
}
export type Inventory = ReturnType<typeof inspect>
