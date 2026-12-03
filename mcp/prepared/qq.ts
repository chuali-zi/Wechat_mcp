import { createHash } from 'node:crypto'
import { setImmediate as yieldThread } from 'node:timers/promises'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Catalog } from './catalog'

type Args = Record<string, any>
type Kind = 'private' | 'group'
type Source = ReturnType<Catalog['list']>[number]
type ChatMeta = { name?: string; member_count?: number; owner?: string; created_at?: number }
type Chat = { id: string; name: string; kind: Kind; last_active: number; first_seen: number; message_count: number;
  member_count: number | null; owner_id: string | null; created_at: number | null; created_source: string | null;
  created_confidence: string | null; name_source: string }
type Position = [number, Kind, string, string]
type Descriptor = {kind: Kind; table: string; columns: Set<string>; rowid: boolean}
type Activity = { kind: Kind; peer: string; first_seen: number; last_active: number; message_count: number }
type PreparedFile = {
  db: DatabaseSync; descriptors: Descriptor[]; metadataTables: string[]
  activity?: { rows: Activity[]; unidentified: number }; details?: Map<string, ChatMeta>
}
type Snapshot = {
  source: Source; account: string; messages: PreparedFile; auxiliary: PreparedFile[]
  omitted: number; listing?: {chats: Chat[]; unidentified: number}
}
const knownTables = [['private', 'c2c_msg_table'], ['group', 'group_msg_table']] as const
const required = ['40001', '40030', '40033', '40050', '40013', '40800']
const validPeer = /^(?:[1-9][0-9]*|u_[A-Za-z0-9_-]+)$/
const validAccount = /^[A-Za-z0-9_.-]{1,128}$/
const maxScanned = 10_000
const maxBlobBytes = 8_000_000
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function qqError(code: string): never {
  throw Object.assign(new Error(code), { code })
}

// Parse only tagged text elements. Unknown wire fields never become message text.
function* fields(bytes: Uint8Array): Generator<[number, number, number | Uint8Array]> {
  let offset = 0
  function varint() {
    let value = 0
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++]
      value += (byte % 128) * 2 ** shift
      if (byte < 128) return value
    }
    throw new Error('invalid varint')
  }
  while (offset < bytes.length) {
    const tag = varint()
    const number = Math.floor(tag / 8), wire = tag % 8
    if (!Number.isSafeInteger(tag) || number === 0) throw new Error('invalid tag')
    if (wire === 0) yield [number, wire, varint()]
    else {
      const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1
      if (size < 0 || size > bytes.length - offset) throw new Error('invalid field')
      const start = offset
      offset += size
      yield [number, wire, bytes.subarray(start, offset)]
    }
  }
}

export function decodeQQBody(body: unknown) {
  let unresolved = 0
  const chunks: string[] = []
  try {
    if (body != null && (!(body instanceof Uint8Array) || body.length > maxBlobBytes)) throw new Error('invalid body')
    if (body == null || !(body as Uint8Array).length) unresolved++
    else for (const [n, wire, segment] of fields(body as Uint8Array)) {
      if (n !== 40800 || wire !== 2 || typeof segment === 'number') { unresolved++; continue }
      let kind: number | undefined
      const strings: string[] = []
      for (const [tag, w, value] of fields(segment)) {
        if (tag === 45002 && w === 0 && typeof value === 'number') kind ??= value
        if (tag === 45101 && w === 2 && value instanceof Uint8Array) strings.push(decoder.decode(value))
      }
      if (kind === 1 && strings.length) for (const string of strings) chunks.push(string)
      else unresolved++
    }
  } catch {
    return { text: '', type: 'other', parse_status: 'invalid', unresolved_elements: 1 }
  }
  return { text: chunks.join(''), type: chunks.length && !unresolved ? 'text' : 'other',
    parse_status: unresolved ? 'partial' : 'parsed', unresolved_elements: unresolved }
}

function columnsFor(db: DatabaseSync, table: string) {
  const name = table.replaceAll("'", "''")
  return new Set(db.prepare(`PRAGMA main.table_info('${name}')`).all().map(r => String(r.name)))
}
function tableMap(db: DatabaseSync) {
  // Virtual/shadow tables and views are never queried as message or metadata tables.
  return new Map(db.prepare('PRAGMA main.table_list').all()
    .filter(r => r.schema === 'main' && r.type === 'table').map(r => [String(r.name), !r.wr]))
}
function peerColumn(columns: Set<string>, numeric: string, fallback: string) {
  const uid = columns.has(fallback) ? `CAST("${fallback}" AS TEXT)` : 'NULL'
  return `CASE WHEN "${numeric}" IS NOT NULL AND "${numeric}" != 0 THEN CAST("${numeric}" AS TEXT) ELSE ${uid} END`
}
function asText(columns: Set<string>, name: string) {
  return columns.has(name) ? `CAST("${name}" AS TEXT)` : 'NULL'
}
function messageUnion(file: PreparedFile, bodies: boolean) {
  return file.descriptors.map(({kind, table, columns, rowid}) => {
    const peer = peerColumn(columns, '40030', '40021')
    let select = `SELECT '${kind}' kind, ${peer} peer, "40050" timestamp`
    if (bodies) select += `, CAST("40001" AS TEXT) id, ${rowid ? 'CAST(rowid AS TEXT)' : "'0'"} tie,
      ${peerColumn(columns, '40033', '40020')} sender, "40013" direction,
      CASE WHEN length("40800") > ${maxBlobBytes} THEN -1 ELSE "40800" END body,
      ${asText(columns, '40093')} nickname, ${asText(columns, '40090')} card`
    return select + ` FROM main."${table}"`
  }).join(' UNION ALL ')
}

function metadata(file: PreparedFile) {
  if (file.details) return file.details
  const result = new Map<string, ChatMeta>()
  for (const table of file.metadataTables) {
    const group = table !== 'profile_info_v6'
    const columns = columnsFor(file.db, table)
    const pick = (...names: string[]) => names.find(n => columns.has(n))
    const key = group ? pick('60001', 'group_id', 'group_code') : pick('1002')
    if (!key) continue
    const names = (group ? ['60026', '60007'] : ['20009', '20002']).filter(c => columns.has(c))
    const owner = group && pick('owner_id', 'owner_uin', 'group_owner')
    const count = group && pick('member_count', 'member_num')
    const created = group && pick('create_time', 'created_at')
    const name = [...names.map(n => `nullif(CAST("${n}" AS TEXT),'')`), 'NULL']
    const selectedName = names.length ? `coalesce(${name.join(', ')})` : 'NULL'
    const select = `SELECT CAST("${key}" AS TEXT) peer, ${selectedName} name,
      ${owner ? `CAST("${owner}" AS TEXT)` : 'NULL'} owner,
      ${count ? `"${count}"` : 'NULL'} n, ${created ? `"${created}"` : 'NULL'} created FROM main."${table}"`
    for (const row of file.db.prepare(select).iterate()) {
      const key = `${group ? 'group' : 'private'}:${row.peer}`
      const details = result.get(key) || {}
      if (row.name) details.name = String(row.name)
      if (row.owner) details.owner = String(row.owner)
      if (typeof row.n === 'number' && row.n >= 0) details.member_count = row.n
      if (typeof row.created === 'number' && row.created > 0 && row.created < 1e11) details.created_at = row.created
      result.set(key, details)
    }
  }
  file.details = result
  return result
}

function activity(file: PreparedFile) {
  if (file.activity) return file.activity
  const sql = `SELECT kind, peer, MAX(timestamp) last, MIN(timestamp) first, COUNT(*) n
    FROM (${messageUnion(file, false)}) GROUP BY kind, peer ORDER BY last DESC, kind, peer`
  const rows: Activity[] = []
  let unidentified = 0
  for (const row of file.db.prepare(sql).iterate()) {
    if (typeof row.peer !== 'string' || !validPeer.test(row.peer)) { unidentified += Number(row.n); continue }
    rows.push({ kind: row.kind as Kind, peer: row.peer, first_seen: Number(row.first),
      last_active: Number(row.last), message_count: Number(row.n) })
  }
  file.activity = { rows, unidentified }
  return file.activity
}

function findChats(snapshot: Snapshot, args: Args) {
  if (args.member || args.creator) qqError('QQ_OPTION_UNSUPPORTED')
  if (!snapshot.listing) {
    // Only compose the display list again. Each unchanged SQLite handle retains its own decoded rows.
    const details = new Map<string, ChatMeta>()
    for (const file of snapshot.auxiliary) {
      for (const [key, meta] of metadata(file)) details.set(key, { ...details.get(key), ...meta })
    }
    const { rows, unidentified } = activity(snapshot.messages)
    const chats = rows.map(({ kind, peer, last_active, first_seen, message_count }) => {
      const key = kind + ':' + peer, id = 'qq:' + snapshot.account + ':' + key
      const info = details.get(key)
      const name = snapshot.source.chat_names?.[id] ?? info?.name
      return { id, kind, name: name || peer, last_active, first_seen, message_count,
        member_count: info?.member_count ?? null,
        owner_id: info?.owner ? `qq:${snapshot.account}:person:${info.owner}` : null, created_at: info?.created_at ?? null,
        created_source: info?.created_at ? 'group_info.create_time' : null, created_confidence: info?.created_at ? 'database' : null,
        name_source: name ? 'contact_or_configured' : 'id' }
    })
    snapshot.listing = { chats, unidentified }
  }
  const query = String(args.query || '').toLowerCase(), owner = String(args.owner || '').toLowerCase()
  const chats = snapshot.listing.chats.filter(c =>
    (!args.kind || args.kind === 'all' || args.kind === c.kind) &&
    (!query || (c.name + ' ' + c.id.split(':').at(-1)).toLowerCase().includes(query)) &&
    (!owner || c.owner_id?.toLowerCase().includes(owner)) &&
    c.last_active >= (args._active_since ?? -Infinity) &&
    (c.created_at ?? c.first_seen) >= (args._created_since ?? -Infinity))
  if (args.sort === 'created_at') chats.sort((a, b) =>
    (b.created_at ?? b.first_seen) - (a.created_at ?? a.first_seen) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const start = args._offset || 0, end = start + (args.limit || 20)
  return { chats: chats.slice(start, end), has_more: chats.length > end, position: end, unidentified_messages: snapshot.listing.unidentified }
}

export function foldQQ(text: string) {
  // Uppercase then lowercase expands multi-letter case mappings (for example, ß -> ss).
  return text.toUpperCase().toLowerCase().replace(/ς/g, 'σ')
}
async function readRows(db: DatabaseSync, snapshot: Snapshot, search: boolean, args: Args, signal?: AbortSignal) {
  const params: SQLInputValue[] = [args._begin, args._end]
  const where = ['timestamp >= ?', 'timestamp < ?']
  if (args.chat_ids?.length) {
    const clauses: string[] = []
    for (const id of args.chat_ids) {
      const [platform, account, kind, peer, ...extra] = id.split(':')
      if (platform !== 'qq' || account !== snapshot.account || !['private', 'group'].includes(kind) ||
        !peer || !validPeer.test(peer) || extra.length) qqError('INVALID_CHAT_ID')
      clauses.push('(kind=? AND peer=?)')
      params.push(kind, peer)
    }
    where.push('(' + clauses.join(' OR ') + ')')
  }
  const desc = args.direction === 'desc', order = desc ? 'DESC' : 'ASC'
  const keys = ['timestamp', 'kind', 'CAST(id AS INTEGER)', 'CAST(tie AS INTEGER)']
  let position: Position | undefined = args._position
  if (position) {
    where.push(`(${keys.join(',')}) ${desc ? '<' : '>'} (?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER))`)
    params.push(...position)
  }
  const statement = db.prepare(`SELECT * FROM (${messageUnion(snapshot.messages, true)}) WHERE ${where.join(' AND ')}
    ORDER BY ${keys.map(k => k + ' ' + order).join(', ')} LIMIT ${maxScanned + 1}`)
  const messages = []
  let scanned = 0, used = 0, unresolved = 0, unidentified = 0, more = false
  const terms = (args.query?.terms || []).map(foldQQ)
  const limit = args.limit || 500, budget = args.max_chars || (search ? 40000 : 120000)
  for (const row of statement.iterate(...params)) {
    if (scanned >= maxScanned || messages.length >= limit) { more = true; break }
    if (scanned && scanned % 128 === 0) {
      await yieldThread()
      if (signal?.aborted) qqError('CANCELLED')
    }
    const next: Position = [Number(row.timestamp), row.kind as Kind, String(row.id), String(row.tie)]
    if (typeof row.peer !== 'string' || !validPeer.test(row.peer)) {
      scanned++; unidentified++; position = next; continue
    }
    const chat = `qq:${snapshot.account}:${row.kind}:${row.peer}`
    const parsed = decodeQQBody(row.body)
    const message = { id: `${chat}:${row.id}`, chat_id: chat,
      sender_id: row.sender ? `qq:${snapshot.account}:person:${row.sender}` : null,
      sender_name: row.card || row.nickname || row.sender || null, timestamp: next[0],
      is_self: row.direction === 0 ? false : row.direction === 1 || row.direction === 2 ? true : null, ...parsed }
    let match = (!args.sender_ids?.length || args.sender_ids.includes(message.sender_id)) &&
      (!args.types?.length || args.types.includes(message.type))
    if (match && search) {
      const text = foldQQ(parsed.text)
      const hits = terms.map((t: string) => text.includes(t))
      match = args.query.operator === 'all' ? hits.every(Boolean) : hits.some(Boolean)
    }
    if (match) {
      const size = JSON.stringify(message).length + 220
      if (used + size > budget - 900) {
        if (!messages.length) qqError('OUTPUT_BUDGET_TOO_SMALL')
        more = true; break
      }
      used += size; messages.push(message)
    }
    scanned++; unresolved += parsed.unresolved_elements; position = next
  }
  return { messages, has_more: more, position, scanned, unresolved_elements_scanned: unresolved, unidentified_messages: unidentified }
}

export class QQReader {
  private cached?: { revision: string; snapshot: Snapshot }
  private files = new WeakMap<DatabaseSync, PreparedFile>()
  constructor(private catalog: Catalog) {}
  clear() { this.cached = undefined; this.files = new WeakMap() }
  private revision(sources: Source[]) {
    const revisions = sources.map(s => {
      let stamp: string
      try { stamp = this.catalog.revision(s.id) }
      catch { stamp = 'unavailable' }
      return [s.id, s.account, s.role, stamp]
    })
    return createHash('sha256').update(JSON.stringify([this.catalog.manifestGeneration('qq'), revisions])).digest('hex')
  }
  private inspectFile(db: DatabaseSync): PreparedFile {
    const cached = this.files.get(db)
    if (cached) return cached
    const tables = tableMap(db)
    const descriptors = knownTables.filter(([, table]) => tables.has(table)).map(([kind, table]) => {
      const columns = columnsFor(db, table)
      if (required.some(name => !columns.has(name))) qqError('QQ_SCHEMA_UNSUPPORTED')
      return { kind, table, columns, rowid: Boolean(tables.get(table)) }
    })
    const metadataTables = ['group_list', 'group_detail_info_ver1', 'profile_info_v6'].filter(t => tables.has(t))
    const file = { db, descriptors, metadataTables }
    this.files.set(db, file)
    return file
  }
  private inspect(sources: Source[]): Snapshot {
    let result: Snapshot | undefined, omitted = 0
    const auxiliary: PreparedFile[] = []
    let firstError: unknown
    for (const source of sources) {
      let file: PreparedFile
      try {
        file = this.inspectFile(this.catalog.open(source.id))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'QQ_SCHEMA_UNSUPPORTED') throw error
        // A missing optional profile database must not take prepared message history offline.
        if (source.role && ['message', 'messages', 'msg'].includes(source.role)) throw error
        firstError ??= error
        omitted++
        continue
      }
      if (file.metadataTables.length) auxiliary.push(file)
      if (!file.descriptors.length) { if (!file.metadataTables.length) omitted++; continue }
      if (result) qqError('QQ_SOURCE_AMBIGUOUS')
      const account = source.account || source.id
      if (!validAccount.test(account)) qqError('QQ_ACCOUNT_INVALID')
      result = { source, account, messages: file, auxiliary, omitted: 0 }
    }
    if (!result && firstError) throw firstError
    if (!result) qqError(sources.length ? 'QQ_SCHEMA_UNSUPPORTED' : 'QQ_SOURCE_REQUIRED')
    const account = result.account
    if (sources.some(s => s.account && s.account !== account)) qqError('QQ_ACCOUNT_MISMATCH')
    result.omitted = omitted
    return result
  }
  async run(tool: string, args: Args, cursorRevision?: string, signal?: AbortSignal) {
    if (signal?.aborted) qqError('CANCELLED')
    const sources = this.catalog.list('qq')
    const revision = this.revision(sources)
    if (cursorRevision && revision !== cursorRevision) qqError('CURSOR_STALE')
    if (revision !== this.cached?.revision) {
      this.cached = undefined
      this.cached = { revision, snapshot: this.inspect(sources) }
    }
    const snapshot = this.cached!.snapshot
    let data: Args
    if (tool === 'get_status') {
      data = { state: 'ready', capabilities: { text: true, live: false, complete_group_members: false, media: false, quotes: false },
        tables: snapshot.messages.descriptors.map(d => d.table), diagnostic: { source: 'prepared_sqlite', database: true } }
    } else if (tool === 'find_chats') data = findChats(snapshot, args)
    else data = await readRows(this.catalog.open(snapshot.source.id), snapshot, tool === 'search_messages', args, signal)
    if (this.revision(this.catalog.list('qq')) !== revision) qqError('QQ_SOURCE_BUSY')
    return { data, uin: snapshot.account, revision, omitted: snapshot.omitted }
  }
}
