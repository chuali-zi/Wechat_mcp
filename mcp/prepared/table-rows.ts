import type { Catalog } from './catalog'

const identifier = { type: 'string', minLength: 1, maxLength: 512 }
export const tableRowsTool = { name: 'read_table_rows',
  description: 'Page through selected ordinary columns of an explicitly configured SQLite table. Row IDs and integers are exact decimal strings. BLOBs and long text return size/type metadata. Continue with the same arguments and the returned after_rowid and revision.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['source_id','table','columns'], properties: {
    source_id: identifier, table: identifier, columns: { type: 'array', minItems: 1, maxItems: 16, items: identifier },
    where: { type: 'object', additionalProperties: false, required: ['column','equals'], properties: {
      column: identifier, equals: { type: 'string', maxLength: 4096, description: 'Bound equality value. SQLite applies the column affinity.' } } },
    after_rowid: { type: 'string', minLength: 1, maxLength: 20 }, revision: { type: 'string', minLength: 1, maxLength: 128 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  } } } as const
const quote = (value: string) => '"' + value.replaceAll('"', '""') + '"'
function fail(code: string): never { throw Object.assign(new Error(code), { code }) }

export function tableRows(catalog: Catalog, args: Record<string, any>) {
  const revision = catalog.revision(args.source_id)
  if ((args.after_rowid !== undefined) !== (args.revision !== undefined)) fail('INVALID_CONTINUATION')
  if (args.revision !== undefined && args.revision !== revision) fail('CURSOR_STALE')
  const columns = args.columns as string[]
  const db = catalog.open(args.source_id)
  const info = db.prepare('PRAGMA main.table_list').all().find(row => row.schema === 'main' && row.type === 'table' && row.name === args.table)
  if (!info || info.wr || args.table.toLowerCase().startsWith('sqlite_')) fail('UNSUPPORTED_TABLE')
  const available = db.prepare('PRAGMA main.table_xinfo(' + quote(args.table) + ')').all()
  const ordinary = new Set(available.filter(c => !c.hidden).map(c => c.name))
  if (new Set(columns).size !== columns.length || [...columns, ...(args.where ? [args.where.column] : [])].some(c => !ordinary.has(c))) fail('INVALID_COLUMN')
  const names = new Set(available.map(c => String(c.name).toLowerCase()))
  const rowid = ['_rowid_','rowid','oid'].find(name => !names.has(name))
  if (!rowid) fail('UNSUPPORTED_TABLE')
  const predicates: string[] = [], bindings: (string|bigint|number)[] = []
  if (args.after_rowid !== undefined) {
    if (!/^(?:0|-?[1-9]\d{0,18})$/.test(args.after_rowid)) fail('INVALID_ROWID')
    const last = BigInt(args.after_rowid)
    if (last !== BigInt.asIntN(64, last)) fail('INVALID_ROWID')
    predicates.push(rowid + '>?')
    bindings.push(last)
  }
  if (args.where) { predicates.push(quote(args.where.column) + '=?'); bindings.push(args.where.equals) }
  const limit = args.limit ?? 25
  // Materialize at most 4 KiB per cell and 256 KiB of returned values per page.
  const projection = columns.flatMap((name, i) => {
    const col = quote(name)
    return [`typeof(${col}) AS t${i}`, `CASE WHEN typeof(${col}) IN ('blob','text') THEN length(CAST(${col} AS BLOB)) END AS n${i}`,
      `CASE WHEN typeof(${col})='blob' OR (typeof(${col})='text' AND length(CAST(${col} AS BLOB))>4096) THEN NULL ELSE ${col} END AS v${i}`]
  })
  const query = `SELECT ${rowid} AS k,${projection.join(',')} FROM main.${quote(args.table)} ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''} ORDER BY ${rowid} LIMIT ?`
  const statement = db.prepare(query)
  statement.setReadBigInts(true)
  const rows: { rowid: string; values: unknown[] }[] = []
  let bytes = 0, more = false
  for (const row of statement.iterate(...bindings, limit + 1)) {
    const values = columns.map((_, i) => {
      const type = row['t' + i], value = row['v' + i]
      if (type === 'blob' || (value === null && type === 'text')) return { type, bytes: Number(row['n' + i]), omitted: true }
      return typeof value === 'bigint' ? String(value) : value
    })
    bytes += Buffer.byteLength(JSON.stringify(values))
    if (rows.length === limit || (rows.length && bytes > 256 * 1024)) { more = true; break }
    rows.push({ rowid: String(row.k), values })
  }
  if (catalog.revision(args.source_id) !== revision) fail('CURSOR_STALE')
  return { source_id: args.source_id, table: args.table, columns, rows, revision, has_more: more, after_rowid: more ? rows.at(-1)!.rowid : null }
}
