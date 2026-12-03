import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { zstdDecompressSync } from 'node:zlib'
import type { Catalog } from './catalog'
import { groupNicknames } from './group-nicknames'

type Row = Record<string, any>
type Table = { name: string; columns?: Set<string> }
type Source = { id: string; revision: string; db: DatabaseSync; tables: Map<string, Table>; contacts: boolean; sessions: boolean; messages: boolean }
type Snapshot = { sources: Source[]; unavailable: number; revision: string }
type Shard = { source: Source; table: Table; mapping: Table }
type Position = [number | string, number | string, number | string, string]
type Cursor = { stream: Generator<Row>; size: number; revision: string; next?: Row; touched: number }
const requiredMessage = ['local_id', 'local_type', 'create_time', 'message_content', 'real_sender_id']
const msgPattern = /^msg_[a-f0-9]{32}$/
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"'
const msgName = (session: string) => 'msg_' + createHash('md5').update(session).digest('hex')
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const textLimit = 16 * 1024 * 1024
function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}
function columns(db: DatabaseSync, table: Table) {
  if (!table.columns) table.columns = new Set(db.prepare(`PRAGMA main.table_xinfo('${table.name.replaceAll("'", "''")}')`).all().map(row => String(row.name).toLowerCase()))
  return table.columns
}
function has(source: Source, name: string, required: string[]) {
  const table = source.tables.get(name)
  return !!table && required.every(key => columns(source.db, table).has(key))
}
function inspect(id: string, revision: string, db: DatabaseSync): Source {
  const tables = new Map<string, Table>()
  for (const row of db.prepare('PRAGMA main.table_list').all()) {
    if (row.schema !== 'main' || row.type !== 'table') continue
    tables.set(String(row.name).toLowerCase(), { name: String(row.name) })
  }
  const source: Source = { id, revision, db, tables, contacts: false, sessions: false, messages: false }
  source.contacts = has(source, 'contact', ['username'])
  source.sessions = has(source, 'sessiontable', ['username', 'last_timestamp'])
  source.messages = has(source, 'name2id', ['user_name']) && [...tables.keys()].some(name => msgPattern.test(name) && has(source, name, requiredMessage))
  return source
}
function projection(names: Set<string>, fields: string[], prefix = '') {
  return fields.filter(name => names.has(name.toLowerCase())).map(name => prefix + quote(name) + ' AS ' + quote(name)).join(', ')
}
function prepare(db: DatabaseSync, sql: string) {
  const statement = db.prepare(sql)
  statement.setReadBigInts(true)
  return statement
}
function safeIntegers(row: Row) {
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (typeof value === 'bigint') row[key] = Number.isSafeInteger(Number(value)) ? Number(value) : String(value)
  }
  return row
}
function readRows(source: Source, table: string, fields: string[], users?: string[]) {
  const info = source.tables.get(table)!
  const selected = projection(columns(source.db, info), fields)
  const sql = 'SELECT ' + selected + ' FROM ' + quote(info.name)
  if (!users) return prepare(source.db, sql).all().map(safeIntegers)
  const rows: Row[] = []
  for (let start = 0; start < users.length; start += 500) {
    const batch = users.slice(start, start + 500)
    rows.push(...prepare(source.db, sql + ' WHERE username IN (' + batch.map(() => '?').join(',') + ')').all(...batch).map(safeIntegers))
  }
  return rows
}
function body(row: Row) {
  let raw = row.message_content
  let mark = Number(row.WCDB_CT_message_content ?? 0)
  if ((raw == null || raw.length === 0) && row.compress_content?.length) { raw = row.compress_content; mark = 0 }
  const isText = (BigInt(row.local_type) & 65535n) === 1n
  const compressed = mark === 4 || (raw instanceof Uint8Array && raw.length >= 4 && Buffer.from(raw.buffer, raw.byteOffset, 4).readUInt32LE() === 0xfd2fb528)
  if (mark !== 0 && mark !== 4 && isText) throw failure('UNSUPPORTED_COMPRESSION', '消息使用了未知的文字压缩标记。')
  if (typeof raw === 'string' && !compressed && Buffer.byteLength(raw) <= textLimit) return raw
  if (raw == null && !isText) return ''
  if (!(raw instanceof Uint8Array) || raw.length > textLimit) throw failure('TEXT_DECODE_FAILED', '消息内容格式或大小超出可读取范围。')
  try {
    return decoder.decode(compressed ? zstdDecompressSync(raw, { maxOutputLength: textLimit }) : raw)
  } catch {
    if (!isText && !compressed) return Buffer.from(raw).toString('hex')
    throw failure('TEXT_DECODE_FAILED', '消息内容无法完整解码。')
  }
}
function normalizeRow(raw: Row, shard: Shard, owner: string) {
  const row = safeIntegers(raw)
  row.message_content = body(row)
  delete row.compress_content
  row._prepared_text = true
  // Ancillary XML fields can be BLOBs too. Preserve old metadata semantics.
  for (const key of Object.keys(row)) {
    const value = row[key]
    if (value instanceof Uint8Array) {
      try { row[key] = decoder.decode(value) } catch { row[key] = Buffer.from(value).toString('hex') }
    }
  }
  row.sender_username ||= ''
  if (!row.sender_username && (BigInt(row.local_type) & 65535n) === 1n) throw failure('SENDER_UNRESOLVED', '无法识别文字消息发送者。')
  row.computed_is_send = Number(row.sender_username === owner)
  row.server_id = String(row.server_id || 0)
  row.sort_seq ??= row.local_id
  row._relative_db = shard.source.id
  row._table_name = shard.table.name
  return row
}
function position(row: Row): Position { return [row.create_time, row.sort_seq ?? row.local_id, row.local_id, row._relative_db] }
function compare(a: Row, b: Row) {
  for (const field of ['create_time', 'sort_seq', 'local_id']) {
    if (a[field] === b[field]) continue
    const left = BigInt(a[field]), right = BigInt(b[field])
    if (left !== right) return left < right ? -1 : 1
  }
  return a._relative_db < b._relative_db ? -1 : a._relative_db > b._relative_db ? 1 : 0
}
function signature(row: Row) {
  return createHash('sha256').update(JSON.stringify([row.message_content, row.sender_username, row.create_time, row.local_type])).digest('base64')
}
function* rowsIn(shard: Shard, owner: string, args: Row, exact?: Record<string, SQLInputValue>): Generator<Row> {
  const { source, table, mapping } = shard
  const names = columns(source.db, table)
  const sequence = names.has('sort_seq') ? 'm.sort_seq' : 'm.local_id'
  const filters: string[] = [], values: SQLInputValue[] = []
  for (const [key, expression] of [['beginTimestamp', 'm.create_time >= ?'], ['endTimestamp', 'm.create_time <= ?']]) {
    if (args[key] != null && (args[key] !== 0 || args.boundedRange)) { filters.push(expression); values.push(args[key]) }
  }
  // The high bits carry subtypes. Keep app messages for XML classification (file,
  // link, quote, etc.) and stickers alongside pictures, as normalizeMessage does.
  if (args.attachmentKind) {
    const candidates = args.attachmentKind === 'image' ? [3, 47]
      : args.attachmentKind === 'file' ? [49] : [3, 47, 49]
    // Some prepared schemas store 64-bit decimal codes as TEXT. SQLite's
    // integer coercion can saturate them; let the BigInt classifier handle those.
    filters.push("(typeof(m.local_type) <> 'integer' OR (m.local_type & 65535) IN (" + candidates.map(() => '?').join(',') + '))')
    values.push(...candidates)
  }
  if (args.afterPosition) {
    filters.push('(m.create_time, ' + sequence + ', m.local_id, ?) ' + (args.ascending ? '>' : '<') + ' (?, ?, ?, ?)')
    values.push(source.id, ...args.afterPosition)
  }
  for (const [field, value] of Object.entries(exact || {})) {
    if (!names.has(field)) throw failure('UNSUPPORTED_SCHEMA', '消息表缺少定位字段。')
    filters.push('m.' + quote(field) + ' = ?')
    values.push(value)
  }
  const order = args.ascending ? ' ASC' : ' DESC'
  const selected = projection(names, [...requiredMessage, 'server_id', 'sort_seq', 'compress_content', 'WCDB_CT_message_content',
    'source', 'msg_source', 'message_source', 'msgSource', 'source_xml'], 'm.')
  const sql = 'SELECT ' + selected + ', n.user_name AS sender_username FROM ' + quote(table.name) + ' m LEFT JOIN ' +
    quote(mapping.name) + ' n ON n.rowid=m.real_sender_id' + (filters.length ? ' WHERE ' + filters.join(' AND ') : '') +
    ' ORDER BY m.create_time' + order + ', ' + sequence + order + ', m.local_id' + order + (args.limit != null ? ' LIMIT ?' : '')
  if (args.limit != null) values.push(args.limit)
  for (const row of prepare(source.db, sql).iterate(...values)) yield normalizeRow(row, shard, owner)
}

export class WechatReader {
  private cache = new Map<string, Source>()
  private cursors = new Map<number, Cursor>()
  private counter = 0
  private staleThrough = 0
  private current?: Snapshot
  private tableDomain = new Set<string>()
  private profileHashes = new WeakMap<Row, string>()
  private shardNames = new WeakMap<Source, { hits: Map<string,string>; complete: boolean }>()
  private evidence = new Map<string, { firstAt: number; createdAt: number }>()
  private evidenceRevision = ''
  private contacts = new WeakMap<Source, Row[]>()
  private sessions = new WeakMap<Source, Row[]>()
  private discovery?: { revision: string; all: Row[]; observed: Row[]; unidentified: number }
  private rooms = new WeakMap<Source, Row[]>()

  constructor(private readonly catalog: Catalog, private readonly accountId: string) {}

  snapshot(): Snapshot {
    const active = new Set<string>()
    const sources: Source[] = []
    let unavailable = 0
    const revisions: string[][] = []
    for (const entry of this.catalog.list('wechat')) {
      if (entry.role === 'assets' || (entry.account && entry.account !== this.accountId)) continue
      active.add(entry.id)
      try {
        const revision = this.catalog.revision(entry.id)
        let source = this.cache.get(entry.id)
        if (!source || source.revision !== revision) {
          source = inspect(entry.id, revision, this.catalog.open(entry.id))
          this.cache.set(entry.id, source)
        }
        if (source.messages || source.contacts || source.sessions) sources.push(source)
        else unavailable++
        revisions.push([entry.id, revision])
      } catch {
        unavailable++
        this.cache.delete(entry.id)
        revisions.push([entry.id, 'unavailable'])
      }
    }
    const revision = JSON.stringify(revisions)
    if (this.current?.revision === revision) return this.current
    for (const id of this.cache.keys()) if (!active.has(id)) this.cache.delete(id)
    // Release old generators and buffered rows immediately when a grant or file changes.
    this.staleThrough = this.counter
    for (const key of this.cursors.keys()) this.drop(key)
    this.discovery = undefined
    this.evidence.clear()
    return this.current = { sources, unavailable, revision }
  }
  status(snapshot = this.snapshot()) {
    if (this.current !== snapshot) throw failure('CURSOR_STALE', '来源版本已变化，请重新查询。')
    const { sources, unavailable } = snapshot
    const messageShards = sources.filter(source => source.messages).length
    const hasContacts = sources.some(source => source.contacts)
    const hasSessions = sources.some(source => source.sessions)
    return { usable: sources.length > 0, partial: unavailable > 0 || !hasContacts || !hasSessions || !messageShards, unavailable, messageShards, hasContacts, hasSessions }
  }

  private shards(sources: Source[], sessionId: string) {
    if (!sources.some(source => source.messages)) throw failure('UNSUPPORTED_SCHEMA', '未提供受支持的微信消息分库。')
    const name = msgName(sessionId)
    const shards: Shard[] = []
    for (const source of sources) {
      const table = source.tables.get(name)
      if (!table) continue
      if (!has(source, name, requiredMessage) || !has(source, 'name2id', ['user_name'])) throw failure('UNSUPPORTED_SCHEMA', '所选会话的消息表结构尚未适配。')
      shards.push({ source, table, mapping: source.tables.get('name2id')! })
    }
    return shards
  }

  private *stream(shards: Shard[], args: Row): Generator<Row> {
    const streams = shards.map(shard => rowsIn(shard, this.accountId, args))
    const seen = new Map<string, string>()
    try {
      const heads = streams.map(stream => stream.next())
      while (true) {
        let best = -1
        for (let index = 0; index < heads.length; index++) {
          if (heads[index].done) continue
          if (best < 0 || compare(heads[index].value!, heads[best].value!) * (args.ascending ? 1 : -1) < 0) best = index
        }
        if (best < 0) break
        const row = heads[best].value!
        if (row.server_id === '0') yield row
        else {
          const hash = signature(row)
          const prior = seen.get(row.server_id)
          if (!prior) { seen.set(row.server_id, hash); yield row }
          else if (prior !== hash) throw failure('MESSAGE_CONFLICT', '同一消息 ID 出现冲突。')
        }
        heads[best] = streams[best].next()
      }
    } finally {
      for (const stream of streams) {
        try { stream.return(undefined) } catch { /* source handle may have been replaced */ }
      }
    }
  }

  private locate(shards: Shard[], locator: Row): Row {
    let match: Row | undefined
    let selected = shards
    let exact: Record<string, SQLInputValue>
    if (locator?.serverId != null && /^-?[1-9]\d*$/.test(String(locator.serverId))) {
      exact = { server_id: String(locator.serverId) }
    } else {
      if (!locator || !Number.isSafeInteger(locator.createTime) || !/^\d+$/.test(String(locator.localId)) || typeof locator.table !== 'string')
        throw failure('INVALID_LOCATOR', '消息定位信息不完整。')
      selected = shards.filter(shard => shard.source.id === locator.relativeDb && shard.table.name.toLowerCase() === locator.table.toLowerCase())
      if (!selected.length) throw failure('INVALID_LOCATOR', '消息定位信息不属于所选会话。')
      exact = { local_id: String(locator.localId), create_time: locator.createTime }
    }
    for (const shard of selected) {
      for (const row of rowsIn(shard, this.accountId, { ascending: true }, exact)) {
        if (match && signature(match) !== signature(row)) throw failure('MESSAGE_CONFLICT', '同一消息 ID 出现冲突。')
        match ??= row
      }
    }
    if (!match) throw failure('MESSAGE_NOT_FOUND', '找不到对应的本地消息。')
    return match
  }

  private drop(key: number) {
    const cursor = this.cursors.get(key)
    this.cursors.delete(key)
    // Replacing a source closes its SQLite handle before the cursor is invalidated.
    try { cursor?.stream.return(undefined) } catch { /* the invalidated statement is already closed */ }
  }
  private open(shards: Shard[], args: Row, revision: string) {
    const now = Date.now()
    for (const [id, entry] of this.cursors) if (now - entry.touched > 600_000) this.drop(id)
    if (this.cursors.size >= 256) throw failure('CURSOR_LIMIT', '打开的消息查询过多，请关闭查询或稍后重试。')
    const cursor = ++this.counter
    this.cursors.set(cursor, { size: Math.min(1000, Math.max(1, args.batchSize || 100)), stream: this.stream(shards, args), touched: now, revision })
    return { success: true, cursor }
  }
  private page(key: number, revision: string) {
    const cursor = this.cursors.get(key)
    if (!cursor && Number.isSafeInteger(key) && key > 0 && key <= this.staleThrough) throw failure('CURSOR_STALE', '来源版本已变化，请重新查询。')
    if (!cursor) throw failure('CURSOR_CLOSED', '消息分页已经结束或过期。')
    if (cursor.revision !== revision) { this.drop(key); throw failure('CURSOR_STALE', '来源版本已变化，请重新查询。') }
    const rows: Row[] = []
    try {
      let bodyBytes = 0
      if (cursor.next) { rows.push(cursor.next); bodyBytes = Buffer.byteLength(cursor.next.message_content) }
      while (rows.length < cursor.size && bodyBytes < 4 * 1024 * 1024) {
        const next = cursor.stream.next()
        if (next.done) break
        rows.push(next.value)
        bodyBytes += Buffer.byteLength(next.value.message_content)
      }
      const next = cursor.stream.next()
      if (next.done) this.drop(key)
      else { cursor.next = next.value; cursor.touched = Date.now() }
      return { success: true, rows, hasMore: !next.done }
    } catch (error) { this.drop(key); throw error }
  }

  private readContacts(sources: Source[], users?: string[]) {
    const results: Row[] = []
    for (const source of sources.filter(s => s.contacts)) {
      let rows = users ? undefined : this.contacts.get(source)
      if (!rows) {
        rows = readRows(source, 'contact', ['username', 'alias', 'nick_name', 'remark', 'local_type'], users)
        for (const row of rows) {
          if (typeof row.username !== 'string') throw failure('UNSUPPORTED_SCHEMA', '联系人标识格式无效。')
          row.local_type ??= row.username.endsWith('@chatroom') ? 2 : row.username.startsWith('gh_') ? 3 : 1
        }
        if (!users) this.contacts.set(source, rows)
      }
      for (const row of rows) results.push(row)
    }
    return results
  }

  private sessionRows(source: Source) {
    let rows = this.sessions.get(source)
    if (!rows) {
      rows = readRows(source, 'sessiontable', ['username', 'last_timestamp', 'sort_timestamp', 'first_timestamp', 'last_msg_type', 'unread_count'])
      this.sessions.set(source, rows)
    }
    return rows
  }

  private discover(sources: Source[], revision: string, observedOnly: boolean) {
    if (observedOnly && !sources.some(source => source.messages)) throw failure('FEATURE_UNAVAILABLE', '全局搜索需要已适配的消息分库。')
    if (this.discovery?.revision !== revision) {
      const profiles = new Map<string, Row>(this.readContacts(sources).map(row => [row.username, row]))
      const tables = new Set(sources.flatMap(source => [...source.tables.keys()].filter(name => msgPattern.test(name))))
      // A new hash may correspond to a name in any shard, including an unchanged one.
      // Results of a full name scan remain reusable while the vocabulary is unchanged.
      if (tables.size !== this.tableDomain.size || [...tables].some(table => !this.tableDomain.has(table))) {
        this.tableDomain = new Set(tables)
        this.shardNames = new WeakMap()
      }
      const infer = (user: string) => ({ username: user, local_type: user.endsWith('@chatroom') ? 2 : user.startsWith('gh_') ? 3 : 1 })
      const matched = new Map<string, Row>()
      const match = (table: string, user: string) => {
        if (tables.delete(table)) matched.set(user, profiles.get(user) || infer(user))
      }
      const matchProfile = (row: Row) => {
        if (!tables.size) return
        let hash = this.profileHashes.get(row)
        if (!hash) { hash = msgName(row.username); this.profileHashes.set(row, hash) }
        match(hash, row.username)
      }
      for (const row of profiles.values()) matchProfile(row)
      for (const source of sources.filter(s => s.sessions)) {
        for (const row of this.sessionRows(source)) {
          const user = row.username
          if (typeof user === 'string' && user && !profiles.has(user)) {
            profiles.set(user, infer(user))
            matchProfile(row)
          }
        }
      }
      for (const source of sources.filter(s => s.messages)) {
        if (!tables.size) break
        const index = this.shardNames.get(source) || { hits: new Map<string,string>(), complete: false }
        for (const [table,user] of index.hits) match(table,user)
        if (!tables.size || index.complete) continue
        let complete = true
        for (const { user_name } of source.db.prepare('SELECT user_name FROM Name2Id').iterate()) {
          if (typeof user_name !== 'string' || !user_name) continue
          const table = msgName(user_name)
          if (this.tableDomain.has(table)) {
            index.hits.set(table,user_name)
            match(table,user_name)
          }
          if (!tables.size) { complete = false; break }
        }
        // Keep only hash-to-name matches for actual message tables, never every Name2Id row.
        index.complete = complete
        this.shardNames.set(source, index)
      }
      for (const [user, row] of matched) if (!profiles.has(user)) profiles.set(user, row)
      this.discovery = { revision, all: [...profiles.values()], observed: [...matched.values()], unidentified: tables.size }
    }
    return { success: true, contacts: observedOnly ? this.discovery.observed : this.discovery.all, unidentified: this.discovery.unidentified }
  }

  private roomRows(sources: Source[]) {
    return sources.flatMap(source => {
      if (!has(source, 'chat_room', ['username'])) return []
      let rows = this.rooms.get(source)
      if (!rows) {
        const table = source.tables.get('chat_room')!
        const wanted = ['username', 'room_owner', 'owner', 'owner_id', 'chatroom_owner', 'create_time', 'create_timestamp', 'created_at'].filter(key => columns(source.db, table).has(key))
        const canCount = has(source, 'chatroom_member', ['room_id']) && columns(source.db, table).has('id')
        const countSql = canCount ? ', COALESCE(c.n,0) AS member_count' : ''
        const join = canCount ? ' LEFT JOIN (SELECT room_id, COUNT(*) AS n FROM chatroom_member GROUP BY room_id) c ON r.id=c.room_id' : ''
        rows = prepare(source.db, 'SELECT ' + wanted.map(k => 'r.' + quote(k)).join(',') + countSql + ' FROM chat_room r' + join).all().map(safeIntegers)
        this.rooms.set(source, rows)
      }
      return rows
    })
  }

  private hasMembers(source: Source) {
    return has(source, 'chat_room', ['username', 'id', 'ext_buffer']) && has(source, 'chatroom_member', ['room_id', 'member_id']) && has(source, 'name2id', ['username'])
  }
  private members(sources: Source[], username: string) {
    if (!username.endsWith('@chatroom')) throw failure('INVALID_ARGUMENT', '请选择一个群聊。')
    const compatible = sources.filter(source => this.hasMembers(source))
    if (!compatible.length) throw failure('FEATURE_UNAVAILABLE', '未提供已适配的本地群成员资料。')
    for (const source of compatible) {
      const room = prepare(source.db, 'SELECT id,ext_buffer FROM chat_room WHERE username=?').get(username)
      if (!room) continue
      const members = source.db.prepare('SELECT n.username FROM chatroom_member m LEFT JOIN name2id n ON n.rowid=m.member_id WHERE m.room_id=? ORDER BY m.member_id').all(room.id)
      if (!members.length || members.some(member => !member.username)) throw failure('GROUP_MEMBERS_UNAVAILABLE', '当前群成员名单为空或不完整。')
      const users = members.map(member => String(member.username))
      const names = groupNicknames(room.ext_buffer)
      const profiles = new Map<string, Row>()
      for (const kind of ['stranger', 'contact']) {
        if (has(source, kind, ['username'])) for (const row of readRows(source, kind, ['username', 'nick_name', 'remark'], users)) profiles.set(row.username, row)
      }
      return users.map(user => {
        const profile = profiles.get(user), nickname = names.get(user)
        return { username: user, nickname: profile?.nick_name || '', remark: profile?.remark || '', groupNickname: nickname ?? null, groupNicknameState: nickname == null ? 'unknown' : nickname.trim() ? 'set' : 'not_set' }
      })
    }
    throw failure('GROUP_NOT_FOUND', '没有所选群的成员资料。')
  }

  private creation(sources: Source[], ids: string[], revision: string) {
    if (this.evidenceRevision !== revision) { this.evidence.clear(); this.evidenceRevision = revision }
    const entries: Record<string, { firstAt: number; createdAt: number }> = Object.create(null)
    const deadline = Date.now() + 5000
    const unique = new Set(ids)
    for (const id of unique) {
      let value = this.evidence.get(id)
      if (!value) {
        if (Date.now() >= deadline) continue
        value = { firstAt: 0, createdAt: 0 }
        for (const shard of this.shards(sources, id)) {
          const table = quote(shard.table.name)
          const fields = projection(columns(shard.source.db, shard.table), ['local_type', 'create_time', 'message_content', 'WCDB_CT_message_content', 'compress_content'])
          const sql = 'SELECT ' + fields + ' FROM ' + table + ' ORDER BY create_time ASC, local_id ASC LIMIT 50'
          for (const raw of prepare(shard.source.db, sql).iterate()) {
            const row = safeIntegers(raw), time = Number(row.create_time)
            if (time > 0 && (!value.firstAt || time < value.firstAt)) value.firstAt = time
            if ((BigInt(row.local_type) & 65535n) === 10000n && /你创建了群聊|you created (?:a |the )?group chat/i.test(body(row)) && (!value.createdAt || time < value.createdAt)) value.createdAt = time
          }
        }
        this.evidence.set(id, value)
      }
      entries[id] = value
    }
    return { success: true, entries, remaining: unique.size - Object.keys(entries).length }
  }

  call(method: string, args: Row = {}, snapshot?: Snapshot): any {
    try { return this.dispatch(method, args, snapshot) } catch (error) {
      if (error instanceof Error && 'code' in error && !String(error.code).startsWith('ERR_')) throw error
      throw failure('SOURCE_INVALID', '微信 SQLite 数据或字段值无法读取。')
    }
  }

  private dispatch(method: string, args: Row, snapshot?: Snapshot): any {
    if (method === 'closeMessageCursor') { this.drop(args.cursor); return { success: true } }
    const state = snapshot ?? this.snapshot()
    if (this.current !== state) throw failure('CURSOR_STALE', '来源版本已变化，请重新查询。')
    const { sources, revision } = state
    if (method === 'fetchMessageBatch') return this.page(args.cursor, revision)
    if (!sources.length) throw failure('UNSUPPORTED_SCHEMA', '未提供可读取的微信 SQLite 结构。')
    switch (method) {
      case 'getContactsCompact':
        if (args.includeObserved) return this.discover(sources, revision, !!args.observedOnly)
        if (!sources.some(s => s.contacts)) throw failure('FEATURE_UNAVAILABLE', '未提供受支持的联系人表。')
        return { success: true, contacts: this.readContacts(sources, args.usernames) }
      case 'getDisplayNames':
        return { success: true, map: Object.fromEntries(this.readContacts(sources, args.usernames || []).map(row => [row.username, row.remark || row.nick_name || row.username])) }
      case 'getSessions':
        return { success: true, sessions: sources.filter(source => source.sessions).flatMap(source => this.sessionRows(source)) }
      case 'getChatRooms': return { success: true, rows: this.roomRows(sources) }
      case 'getGroupMemberCapabilities': return { success: true, complete_group_members: sources.some(source => this.hasMembers(source)) }
      case 'getGroupMembers': return { success: true, members: this.members(sources, args.chatroomId), source: 'contact.chatroom_member' }
      case 'getChatCreationEvidence': return this.creation(sources, args.chatroomIds, revision)
      case 'openMessageCursor': return this.open(this.shards(sources, args.sessionId), args, revision)
      case 'getMessageByLocator': return { success: true, message: this.locate(this.shards(sources, args.sessionId), args.locator) }
      case 'openMessageCursorAround': {
        const shards = this.shards(sources, args.sessionId)
        return this.open(shards, { ascending: args.direction === 'asc', afterPosition: position(this.locate(shards, args.anchorLocator)), batchSize: args.batchSize }, revision)
      }
      default: throw failure('UNKNOWN_METHOD', '不支持此微信读取操作。')
    }
  }

  close() {
    for (const key of this.cursors.keys()) this.drop(key)
    this.cache.clear()
    this.current = undefined
    this.discovery = undefined
    this.tableDomain.clear()
    this.evidence.clear()
  }
}
