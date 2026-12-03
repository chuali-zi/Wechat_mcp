import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Catalog } from '../mcp/prepared/catalog'
import { tableRows } from '../mcp/prepared/table-rows'
test('schema-guided table pages preserve 64-bit row IDs, bound filters and omit large values', t => {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-rows-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dir, 'table.db'))
  db.exec(`CREATE TABLE "future table"(id INTEGER PRIMARY KEY, body, "type" TEXT);
    INSERT INTO "future table" VALUES(-7,NULL,'x'),(1,'skip','y'),(9007199254740993,zeroblob(8000),'x')`)
  db.close()
  const manifest = join(dir, 'm.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: [{ id: 'sample', platform: 'wechat', path: 'table.db' }] }))
  const catalog = new Catalog(manifest)
  try {
    const args = { source_id: 'sample', table: 'future table', columns: ['id','body'], where: { column: 'type', equals: 'x' }, limit: 1 }
    const first = tableRows(catalog, args)
    assert.deepEqual(first.rows, [{ rowid: '-7', values: ['-7', null] }])
    const last = tableRows(catalog, { ...args, after_rowid: first.after_rowid, revision: first.revision })
    assert.deepEqual(last.rows, [{ rowid: '9007199254740993', values: ['9007199254740993', { type: 'blob', bytes: 8000, omitted: true }] }])
    assert.equal(last.has_more, false)
    assert.throws(() => tableRows(catalog, { ...args, after_rowid: '1', revision: 'old' }), { code: 'CURSOR_STALE' })
    assert.throws(() => tableRows(catalog, { ...args, columns: ['unknown'] }), { code: 'INVALID_COLUMN' })
  } finally { catalog.close() }
})
