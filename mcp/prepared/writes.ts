import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmdirSync, unlinkSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { Catalog } from './catalog'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const COPIES = 0x574d4332
const NOTES = 0x574d4e32
const MAX_TEXT = 65536
const MAX_EXPORT = 8 * 1024 * 1024
const PRIVATE_DIR = 'writes-v2'
const string = { type: 'string' }
const rowid = { type: 'string', description: 'Canonical signed decimal SQLite rowid, e.g. "1".' }
const page = { type: 'integer', minimum: 1, maximum: 100 }
const offset = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
function object(properties: Record<string, unknown>, required: string[] = Object.keys(properties)) {
  return { type: 'object' as const, properties, required, additionalProperties: false }
}
function tool(name: string, description: string, inputSchema: ReturnType<typeof object>) {
  return { name, description, inputSchema }
}
export const WRITE_TOOL_DEFINITIONS = [
  tool('write_note_set', 'Replace the local note and tags for a record reference. Empty note and empty tags remove the annotation.', object({
    record_id: string, note: string, tags: { type: 'array', items: string, maxItems: 32 },
  })),
  tool('write_note_list', 'Read local annotations, optionally filtered by record reference and/or exact tag.', object({ record_id: string, tag: string, limit: page, offset }, [])),
  tool('write_copy_export', 'Export selected TEXT cells from one ordinary prepared table into an independent editable SQLite projection. Source rowids are strings.', object({
    source_id: string, table: string, column: string, rowids: { type: 'array', items: rowid, minItems: 1, maxItems: 1000 },
  })),
  tool('write_copy_read', 'Read a page of exported cells and the current revision from an isolated copy.', object({ copy_id: string, limit: page, offset }, ['copy_id'])),
  tool('write_copy_preview', 'Preview a batch of text replacements. Returns the old and new values and a one-use plan valid for five minutes on this server.', object({
    copy_id: string, edits: { type: 'array', minItems: 1, maxItems: 100, items: object({ rowid, text: string }) },
  })),
  tool('write_copy_apply', 'Apply a previewed batch to its isolated copy in one transaction. Returns the identifier of a full pre-edit SQLite backup.', object({ copy_id: string, plan_id: string })),
  tool('write_copy_rollback', 'Restore all exported cells from the latest applied backup of this copy. Previous backups can then be restored in reverse order.', object({ copy_id: string, backup_id: string })),
]

class WriteError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}
function invalid(): never { throw new WriteError('INVALID_ARGUMENT', 'Invalid write tool arguments.') }
function conflict(): never { throw new WriteError('COPY_CONFLICT', 'Copy or plan changed. Read the current copy and create a new preview.') }
function forbidden(): never { throw new WriteError('UNSAFE_STATE', 'Use a separate private state directory with ordinary application-owned files.') }
type Args = Record<string, unknown>
function argsObject(value: unknown, required: string[], optional: string[] = []): Args {
  if (!value || Array.isArray(value) || typeof value !== 'object') return invalid()
  const args = value as Args
  if (required.some(k => !Object.hasOwn(args, k)) || Object.keys(args).some(k => !required.includes(k) && !optional.includes(k))) return invalid()
  return args
}
function str(v: unknown, max = 256, allowEmpty = false): string {
  if (typeof v !== 'string' || (!allowEmpty && !v) || v.includes('\0') || Buffer.byteLength(v) > max) return invalid()
  return v
}
function number(v: unknown, fallback: number, min: number, max: number): number {
  if (v === undefined) return fallback
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) return invalid()
  return v
}
function array(v: unknown, min: number, max: number): unknown[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) return invalid()
  return v
}
function uuid(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) return invalid()
  return v
}
function rowId(v: unknown): string {
  if (typeof v !== 'string' || !/^(0|-?[1-9][0-9]{0,18})$/.test(v)) return invalid()
  const id = BigInt(v)
  if (BigInt.asIntN(64, id) !== id) return invalid()
  return v
}
function sqlName(name: string) { return '"' + name.replaceAll('"', '""') + '"' }
function transaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = body()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // Some I/O failures cause SQLite to roll back automatically.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// The state path is operator configuration. MCP requests can only select generated IDs.
function directory(path: string, privateLeaf = false): void {
  const parent = dirname(path)
  if (parent !== path) directory(parent)
  let st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) {
    // A drive root must already exist. Windows rejects mkdir on an existing root with EPERM.
    if (parent === path) forbidden()
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    st = lstatSync(path)
  }
  if (!st.isDirectory() || st.isSymbolicLink()) forbidden()
  if (privateLeaf && process.platform !== 'win32' && ((st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()))) forbidden()
}
export function ensurePrivateDirectory(path: string): void {
  if (/^(?:\\\\|\/\/)/.test(path)) forbidden()
  directory(resolve(path), true)
}
function checkFile(path: string, optional = false): void {
  let st
  try { st = lstatSync(path) }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!st.isFile() || st.nlink !== 1 || st.isSymbolicLink()) forbidden()
}
function reserve(path: string): void {
  closeSync(openSync(path, 'wx', 0o600))
}
function owned(path: string, kind: number, readOnly = false): DatabaseSync {
  checkFile(path)
  for (const suffix of ['-journal', '-wal', '-shm']) checkFile(path + suffix, true)
  // Inspect the application ID before opening for write (including SQLite recovery).
  const fd = openSync(path, 'r')
  const header = Buffer.alloc(72)
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString('ascii', 0, 16) !== 'SQLite format 3\0' || header.readUInt32BE(68) !== kind) forbidden()
  } finally { closeSync(fd) }
  let filename = path
  if (readOnly) {
    // Backups are complete, immutable VACUUM images. Never replay an external WAL or journal.
    const url = pathToFileURL(path)
    url.searchParams.set('mode', 'ro')
    url.searchParams.set('immutable', '1')
    filename = url.href
  }
  const db = new DatabaseSync(filename, { readOnly })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000')
    return db
  } catch (error) { db.close(); throw error }
}
// Flush complete SQLite images before acknowledging an export or committing its backup ID.
// POSIX also permits fsync of the directory entry. Windows supplies file flush only.
function flushPath(path: string, isDir = false) {
  if (isDir && process.platform === 'win32') return
  const fd = openSync(path, isDir ? 'r' : 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function digest(path: string) {
  checkFile(path)
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(path, 'r')
  try {
    let read
    while ((read = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read))
  } finally { closeSync(fd) }
  return hash.digest('hex')
}
function initialize(path: string, kind: number, setup: (db: DatabaseSync) => void): void {
  reserve(path)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA application_id=' + kind)
    transaction(db, () => setup(db!))
  } catch (error) {
    db?.close()
    unlinkSync(path)
    throw error
  }
  db.close()
}

type Row = { rowid: string; text: string }
type Edit = Row & { previous: string }
type Plan = { copy: string; revision: number; expires: number; edits: Edit[] }
type Meta = { copy_id: string; revision: number; head_backup: string | null; head_digest: string | null }
const metadata = (db: DatabaseSync) => db.prepare('SELECT copy_id, revision, head_backup, head_digest FROM copy_meta WHERE id=1').get() as Meta
const COPY_SCHEMA = `
  CREATE TABLE copy_meta(id INTEGER PRIMARY KEY CHECK(id=1), copy_id TEXT NOT NULL, revision INTEGER NOT NULL, head_backup TEXT, head_digest TEXT,
    source_id TEXT NOT NULL, source_table TEXT NOT NULL, source_column TEXT NOT NULL) STRICT;
  CREATE TABLE records(source_rowid INTEGER PRIMARY KEY, text TEXT NOT NULL) STRICT;
`
const NOTE_SCHEMA = `
  CREATE TABLE notes(record_id TEXT PRIMARY KEY, note TEXT NOT NULL) STRICT;
  CREATE TABLE tags(record_id TEXT NOT NULL REFERENCES notes(record_id) ON DELETE CASCADE, tag TEXT NOT NULL,
    PRIMARY KEY(record_id,tag)) WITHOUT ROWID, STRICT;
  CREATE INDEX by_tag ON tags(tag,record_id);
`
type WriteCatalog = Pick<Catalog, 'open' | 'assertOutsideSources'>
export class WriteTools {
  private readonly plans = new Map<string, Plan>()
  constructor(private readonly catalog: WriteCatalog, private readonly stateDir?: string) {}
  close() { this.plans.clear() }
  private root(): string {
    if (!this.stateDir) throw new WriteError('STATE_DIR_REQUIRED', 'Set --state-dir to a private product directory to use write tools.')
    const path = resolve(this.stateDir, PRIVATE_DIR)
    this.catalog.assertOutsideSources(path)
    ensurePrivateDirectory(path)
    return path
  }
  private notes<T>(body: (db: DatabaseSync) => T): T {
    const root = this.root()
    const dir = join(root, 'annotations')
    if (!existsSync(dir)) {
      const temp = join(root, 'init-' + randomUUID())
      mkdirSync(temp, { mode: 0o700 })
      const staged = join(temp, 'notes.sqlite')
      try {
        initialize(staged, NOTES, db => db.exec(NOTE_SCHEMA))
        flushPath(staged)
        flushPath(temp, true)
        // Publishing a complete non-empty directory makes creation atomic across processes.
        // A crash leaves only an unreferenced staging directory, never a half-built notes DB.
        try { renameSync(temp, dir) }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(code || '') || !existsSync(dir)) throw error
        }
        flushPath(root, true)
      } finally {
        if (existsSync(staged)) unlinkSync(staged)
        if (existsSync(temp)) rmdirSync(temp)
      }
    }
    ensurePrivateDirectory(dir)
    const path = join(dir, 'notes.sqlite')
    const db = owned(path, NOTES)
    try { return body(db) } finally { db.close() }
  }
  private copy<T>(id: string, body: (db: DatabaseSync, root: string) => T, readOnly = false): T {
    const root = this.root()
    // Opening the product-owned copy normally lets SQLite recover a hot rollback journal.
    // Metadata reads trigger recovery before page and preview queries switch to query-only.
    const db = owned(join(root, 'copy-' + id + '.sqlite'), COPIES)
    try {
      if (metadata(db)?.copy_id !== id) forbidden()
      if (readOnly) db.exec('PRAGMA query_only=ON')
      return body(db, root)
    } finally { db.close() }
  }
  private noteSet(input: unknown) {
    const a = argsObject(input, ['record_id', 'note', 'tags'])
    const record = str(a.record_id, 1024)
    const note = str(a.note, MAX_TEXT, true)
    const tags = [...new Set(array(a.tags, 0, 32).map(tag => str(tag, 128)))].sort()
    return this.notes(db => transaction(db, () => {
      db.prepare('DELETE FROM notes WHERE record_id=?').run(record)
      if (note || tags.length) {
        db.prepare('INSERT INTO notes VALUES(?,?)').run(record, note)
        const insert = db.prepare('INSERT INTO tags VALUES(?,?)')
        for (const tag of tags) insert.run(record, tag)
      }
      return { saved: Boolean(note || tags.length), tag_count: tags.length }
    }))
  }
  private noteList(input: unknown) {
    const a = argsObject(input, [], ['record_id', 'tag', 'limit', 'offset'])
    const limit = number(a.limit, 25, 1, 100)
    const start = number(a.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const clauses: string[] = []
    const params: string[] = []
    if (a.record_id !== undefined) { clauses.push('n.record_id=?'); params.push(str(a.record_id, 1024)) }
    if (a.tag !== undefined) { clauses.push('n.record_id IN (SELECT record_id FROM tags WHERE tag=?)'); params.push(str(a.tag, 128)) }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : ''
    return this.notes(db => {
      const rows = db.prepare(`SELECT n.record_id,n.note,(SELECT json_group_array(t.tag ORDER BY t.tag)
        FROM tags t WHERE t.record_id=n.record_id) AS tags FROM notes n${where} ORDER BY n.record_id LIMIT ? OFFSET ?`).all(...params, limit + 1, start)
      return { notes: rows.slice(0, limit).map(r => ({ ...r, tags: JSON.parse(String(r.tags)) })), has_more: rows.length > limit }
    })
  }
  private copyExport(input: unknown) {
    const a = argsObject(input, ['source_id', 'table', 'column', 'rowids'])
    const source = str(a.source_id)
    const table = str(a.table, 512)
    const column = str(a.column, 512)
    const ids = array(a.rowids, 1, 1000).map(rowId)
    if (new Set(ids).size !== ids.length) invalid()
    const root = this.root()
    const src = this.catalog.open(source)
    // Direct PRAGMAs avoid table-valued pragma names resolving to a source-owned table.
    const t = src.prepare('PRAGMA main.table_list').all().find(entry => entry.schema === 'main' && entry.name === table)
    if (!t || t.type !== 'table' || t.wr || table.toLowerCase().startsWith('sqlite_')) invalid()
    const quotedTable = "'" + table.replaceAll("'", "''") + "'"
    const cols = src.prepare(`PRAGMA main.table_xinfo(${quotedTable})`).all()
    if (!cols.some(c => c.name === column && c.hidden === 0)) invalid()
    const alias = ['_rowid_', 'rowid', 'oid'].find(candidate => !cols.some(c => String(c.name).toLowerCase() === candidate))
    if (!alias) return invalid()
    const field = sqlName(column)
    // The CASE keeps oversized values, BLOBs and NULL out of JS even on rejection.
    const stmt = src.prepare(`SELECT CAST(${alias} AS TEXT) AS rowid,
      CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=? THEN ${field} END AS text
      FROM main.${sqlName(table)} WHERE ${alias} IN (${ids.map(() => '?').join(',')})`)
    const rows: Row[] = []
    let bytes = 0
    for (const r of stmt.iterate(MAX_TEXT, ...ids.map(id => BigInt(id)))) {
      if (typeof r.text !== 'string' || (bytes += Buffer.byteLength(r.text)) > MAX_EXPORT) invalid()
      rows.push({ rowid: String(r.rowid), text: r.text })
    }
    if (rows.length !== ids.length) invalid()
    const id = randomUUID()
    const filename = 'copy-' + id + '.sqlite'
    initialize(join(root, filename), COPIES, db => {
      db.exec(COPY_SCHEMA)
      db.prepare('INSERT INTO copy_meta VALUES(1,?,0,NULL,NULL,?,?,?)').run(id, source, table, column)
      const insert = db.prepare('INSERT INTO records VALUES(?,?)')
      for (const r of rows) insert.run(BigInt(r.rowid), r.text)
    })
    flushPath(root, true)
    return { copy_id: id, revision: 0, row_count: rows.length, relative_file: PRIVATE_DIR + '/' + filename }
  }
  private copyRead(input: unknown) {
    const a = argsObject(input, ['copy_id'], ['limit', 'offset'])
    const id = uuid(a.copy_id)
    const limit = number(a.limit, 25, 1, 100)
    const start = number(a.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    return this.copy(id, db => {
      db.exec('BEGIN')
      const meta = metadata(db)
      const rows = db.prepare('SELECT CAST(source_rowid AS TEXT) AS rowid,text FROM records ORDER BY source_rowid LIMIT ? OFFSET ?').all(limit + 1, start)
      return { copy_id: id, revision: meta.revision, latest_backup_id: meta.head_backup, rows: rows.slice(0, limit), has_more: rows.length > limit }
    }, true)
  }
  private preview(input: unknown) {
    const a = argsObject(input, ['copy_id', 'edits'])
    const id = uuid(a.copy_id)
    const edits = array(a.edits, 1, 100).map(item => {
      const e = argsObject(item, ['rowid', 'text'])
      return { rowid: rowId(e.rowid), text: str(e.text, MAX_TEXT, true) }
    })
    if (new Set(edits.map(e => e.rowid)).size !== edits.length || edits.reduce((n, e) => n + Buffer.byteLength(e.text), 0) > 1024 * 1024) invalid()
    return this.copy(id, db => {
      db.exec('BEGIN')
      const revision = metadata(db).revision
      const get = db.prepare('SELECT text FROM records WHERE source_rowid=?')
      const changes = edits.map(e => {
        const r = get.get(BigInt(e.rowid))
        if (!r || typeof r.text !== 'string') return invalid()
        return { ...e, previous: r.text }
      })
      const plan = randomUUID()
      const expires = Date.now() + 300_000
      for (const [key, value] of this.plans) if (value.expires <= Date.now()) this.plans.delete(key)
      if (this.plans.size >= 16) this.plans.delete(this.plans.keys().next().value!)
      this.plans.set(plan, { copy: id, revision, expires, edits: changes })
      return { copy_id: id, revision, plan_id: plan, expires_at: new Date(expires).toISOString(), edits: changes }
    }, true)
  }
  private apply(input: unknown) {
    const a = argsObject(input, ['copy_id', 'plan_id'])
    const id = uuid(a.copy_id)
    const token = uuid(a.plan_id)
    const plan = this.plans.get(token)
    if (!plan || plan.copy !== id || plan.expires <= Date.now()) return conflict()
    this.plans.delete(token)
    return this.copy(id, (db, root) => {
      if (metadata(db).revision !== plan.revision) return conflict()
      const backup = randomUUID()
      const filename = 'backup-' + backup + '.sqlite'
      const path = join(root, filename)
      reserve(path)
      let completeBackup = false
      try {
        db.prepare('VACUUM main INTO ?').run(path)
        flushPath(path)
        flushPath(root, true)
        const checksum = digest(path)
        completeBackup = true
        transaction(db, () => {
          // Another server may have changed the copy while VACUUM was taking its snapshot.
          if (metadata(db).revision !== plan.revision) conflict()
          const update = db.prepare('UPDATE records SET text=? WHERE source_rowid=? AND text=?')
          for (const edit of plan.edits) {
            if (update.run(edit.text, BigInt(edit.rowid), edit.previous).changes !== 1) conflict()
          }
          db.prepare('UPDATE copy_meta SET revision=revision+1, head_backup=?,head_digest=? WHERE id=1').run(backup, checksum)
        })
      } catch (error) {
        // If SQLite reports an I/O or commit error, retain the complete pre-edit image.
        // Only discard incomplete snapshots and backups for explicitly rejected conflicts.
        if (!completeBackup || (error instanceof WriteError && error.code === 'COPY_CONFLICT')) unlinkSync(path)
        throw error
      }
      return { copy_id: id, revision: plan.revision + 1, updated: plan.edits.length, backup_id: backup, relative_backup: PRIVATE_DIR + '/' + filename }
    })
  }
  private rollback(input: unknown) {
    const a = argsObject(input, ['copy_id', 'backup_id'])
    const id = uuid(a.copy_id)
    const backup = uuid(a.backup_id)
    return this.copy(id, (db, root) => transaction(db, () => {
      const current = metadata(db)
      if (current.head_backup !== backup) return conflict()
      const path = join(root, 'backup-' + backup + '.sqlite')
      if (digest(path) !== current.head_digest) throw new WriteError('BACKUP_INVALID', 'The pre-edit SQLite backup failed its integrity check.')
      const source = owned(path, COPIES, true)
      try {
        source.exec('BEGIN')
        const before = metadata(source)
        if (before?.copy_id !== id || before.revision >= current.revision) return conflict()
        db.exec('DELETE FROM records')
        const restore = db.prepare('INSERT INTO records VALUES(?,?)')
        for (const r of source.prepare('SELECT CAST(source_rowid AS TEXT) AS rowid,text FROM records').iterate()) {
          restore.run(BigInt(String(r.rowid)), r.text)
        }
        db.prepare('UPDATE copy_meta SET revision=revision+1,head_backup=?,head_digest=? WHERE id=1').run(before.head_backup, before.head_digest)
        return { copy_id: id, revision: current.revision + 1, restored_from: backup, latest_backup_id: before.head_backup }
      } finally { source.close() }
    }))
  }
  call(name: string, input: unknown) {
    let result: Record<string, unknown>
    let error = false
    try {
      let data
      switch (name) {
        case 'write_note_set': data = this.noteSet(input); break
        case 'write_note_list': data = this.noteList(input); break
        case 'write_copy_export': data = this.copyExport(input); break
        case 'write_copy_read': data = this.copyRead(input); break
        case 'write_copy_preview': data = this.preview(input); break
        case 'write_copy_apply': data = this.apply(input); break
        case 'write_copy_rollback': data = this.rollback(input); break
        default: invalid()
      }
      result = { success: true, data }
    } catch (cause) {
      error = true
      result = { success: false, error: cause instanceof WriteError ? { code: cause.code, message: cause.message }
        : { code: 'LOCAL_WRITE_FAILED', message: 'Check the authorized source, private state directory and local SQLite files.' } }
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result, ...(error ? { isError: true } : {}) }
  }
}
