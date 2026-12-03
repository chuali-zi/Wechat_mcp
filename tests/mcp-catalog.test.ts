import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Catalog } from '../mcp/prepared/catalog'

function fixture(t: TestContext, rows?: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-fixture-'))
  const file = join(dir, 'sensitive fixture #%.db')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE contact(username TEXT PRIMARY KEY, nick_name TEXT DEFAULT 'private-default');
    CREATE TABLE "member's" (user TEXT NOT NULL REFERENCES contact(username), rank INTEGER);
    CREATE INDEX "rank idx" ON "member's" (rank DESC, user) WHERE rank > 0;
    INSERT INTO contact VALUES('sensitive-value', 'sensitive-name');
    PRAGMA user_version = 41; PRAGMA application_id = 17;`)
  db.close()
  const config = join(dir, 'local-manifest.json')
  writeFileSync(config, JSON.stringify({version:1, sources:rows ?? [{id:'demo', platform:'wechat', path:file}]}))
  const catalog = new Catalog(config)
  t.after(() => { catalog.close(); rmSync(dir, {recursive:true, force:true}) })
  return { dir, file, catalog, config }
}

test('source inventory reports types, ordered index parts, foreign keys and numeric versions without rows or defaults', t => {
  const { catalog, file, dir } = fixture(t)
  const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex')
  const before = hash(), beforeNames = readdirSync(dir)
  const { status, profiles, userVersion, applicationId, tables, relations } = catalog.schema('demo')
  assert.deepEqual([status, profiles, userVersion, applicationId], ['recognized', ['wechat.contacts'], 41, 17])
  assert.deepEqual(tables.map(t => t.name), ['contact', "member's"])
  const member = tables[1]
  assert.ok(member.columns[0].notNull)
  assert.ok(member.indexes[0].partial)
  assert.deepEqual(member.indexes[0].columns.filter(c => c.key).map(c => [c.name, c.descending]), [['rank', true], ['user', false]])
  assert.deepEqual(relations, [{evidence:'declared', fromTable:"member's", fromColumn:'user', toTable:'contact', toColumn:'username'}])
  const publicResults = JSON.stringify([catalog.diagnostics(), catalog.schema('demo')])
  for (const secret of [dir,'sensitive','private-default']) assert.ok(!publicResults.includes(secret))
  const db = catalog.open('demo')
  assert.equal(db.prepare('PRAGMA query_only').get()?.query_only, 1)
  assert.equal(db.prepare('PRAGMA trusted_schema').get()?.trusted_schema, 0)
  assert.throws(() => db.exec("UPDATE contact SET nick_name='changed'"))
  assert.throws(() => db.exec('PRAGMA query_only=OFF'))
  assert.throws(() => db.exec("ATTACH DATABASE ':memory:' AS other"))
  assert.equal(hash(), before)
  assert.deepEqual(readdirSync(dir), beforeNames)
})

test('unknown schema with a future version enumerates; a missing or corrupt neighbor reports a redacted failure independently', t => {
  const { dir, catalog } = fixture(t, [
    {id:'new', platform:'wechat', path:'new.db'}, {id:'bad', platform:'wechat', path:'private-corrupt.db'},
    {id:'absent', platform:'qq', path:'private-missing.db'}
  ])
  const db = new DatabaseSync(join(dir,'new.db'))
  db.exec('CREATE TABLE future(code INTEGER); PRAGMA user_version=9999'); db.close()
  writeFileSync(join(dir, 'private-corrupt.db'), 'fixture-corrupt'.repeat(100))
  assert.equal(catalog.schema('new').tables[0].name, 'future')
  const result = catalog.diagnostics()
  assert.deepEqual(result.sources.map(r => [r.id,r.status,r.code]), [
    ['new','unknown_schema',undefined], ['bad','unavailable','SOURCE_INVALID'], ['absent','unavailable','SOURCE_UNAVAILABLE']
  ])
  assert.ok(!JSON.stringify(result).includes('private-'))
  assert.throws(() => catalog.revision('/private-arbitrary-path'), /^Error: SOURCE_UNKNOWN$/)
})

test('schema and handles refresh after replacement; sidecars mark an unprepared snapshot without changing it', t => {
  const { dir, file, catalog } = fixture(t)
  const old = catalog.schema('demo')
  assert.equal(catalog.schema('demo'), old)
  const revision = catalog.revision('demo')
  const next = join(dir,'next.db')
  const db = new DatabaseSync(next)
  db.exec('CREATE TABLE future_marker(a INTEGER); PRAGMA user_version=2'); db.close()
  // Close the read handle on Windows before replacing an existing file.
  if (process.platform === 'win32') catalog.close()
  renameSync(next,file)
  assert.notEqual(catalog.revision('demo'), revision)
  assert.equal(catalog.schema('demo').status, 'unknown_schema')
  assert.equal(catalog.schema('demo').userVersion, 2)
  for (const suffix of ['-wal','-journal']) {
    writeFileSync(file + suffix, 'synthetic-pending-changes')
    assert.throws(() => catalog.open('demo'), /SOURCE_NOT_PREPARED/)
    assert.equal(readFileSync(file + suffix,'utf8'), 'synthetic-pending-changes')
    unlinkSync(file + suffix)
  }
  assert.equal(catalog.schema('demo').userVersion, 2)
})

test('QQ display overrides are local adapter inputs and absent from inventory and diagnostics', t => {
  const { catalog } = fixture(t, [{ id:'demo', platform:'qq', path:'sensitive fixture #%.db', account:'demo',
    chat_names:{'qq:demo:private:42':'private-choice'} }])
  assert.equal(catalog.list('qq')[0].chat_names?.['qq:demo:private:42'], 'private-choice')
  assert.doesNotMatch(JSON.stringify([catalog.schema('demo'), catalog.diagnostics()]), /private-choice|qq:demo/)
})

test('manifest scope is explicit, accepts an absolute local path, and rejects duplicate IDs, URLs and state overlap', t => {
  const { config, catalog, dir } = fixture(t)
  assert.deepEqual(new Catalog().list(), [])
  assert.throws(() => catalog.assertOutsideSources(dir), /STATE_OVERLAPS_SOURCE/)
  catalog.assertOutsideSources(join(dir,'private-state'))
  for (const sources of [
    [{id:'bad/path',platform:'wechat',path:'clean.db'}], [{id:'demo',platform:'wechat',path:'file:copy.db'}],
    [{id:'demo',platform:'wechat',path:'https://example.invalid/file.db'}], [{id:'demo',platform:'wechat',path:'//server/share/db'}],
    [{id:'demo',platform:'qq',path:'a.db'},{id:'demo',platform:'qq',path:'b.db'}],
    [{id:'demo',platform:'qq',path:'a.db'},{id:'other',platform:'qq',path:'./a.db'}],
    [{id:'demo',platform:'qq',path:'a.db',account:'a',chat_names:{'qq:b:group:52':'private-choice'}}]
  ]) {
    writeFileSync(config, JSON.stringify({version:1,sources}))
    assert.throws(() => new Catalog(config), /^Error: MANIFEST_INVALID$/)
  }
})

test('opt-in integrity diagnosis identifies corrupt data pages and does not expose SQLite error detail', t => {
  const { catalog, file } = fixture(t)
  assert.equal(catalog.diagnostics().sources[0].integrity, 'unchecked')
  assert.equal(catalog.diagnostics(true).sources[0].integrity, 'ok')
  const db = catalog.open('demo')
  const page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='contact'").get()?.rootpage)
  catalog.close()
  const bytes = readFileSync(file)
  const encodedPageSize = bytes.readUInt16BE(16)
  bytes[(page - 1) * (encodedPageSize === 1 ? 65536 : encodedPageSize)] = 0xff
  writeFileSync(file, bytes)
  const result = catalog.diagnostics(true).sources[0]
  assert.equal(result.status, 'unavailable')
  assert.equal(result.code, 'SOURCE_INVALID')
  assert.doesNotMatch(JSON.stringify(result), /sensitive|malformed|rowid/)
})

test('metadata retains broken views and usable neighboring tables; an empty WAL-mode snapshot creates no sidecars', t => {
  const { catalog, file, dir } = fixture(t)
  const prep = new DatabaseSync(file)
  prep.exec('PRAGMA journal_mode=WAL; CREATE VIEW stale_definition AS SELECT x FROM missing_dependency')
  prep.close()
  const before = readdirSync(dir)
  assert.equal(catalog.diagnostics().sources[0].incompleteTables, 1)
  assert.equal(catalog.schema('demo').tables.find(t => t.name === 'stale_definition')?.metadataStatus, 'unavailable')
  assert.equal(catalog.schema('demo').status, 'recognized')
  assert.deepEqual(readdirSync(dir), before)
})

test('recovery after a transient sidecar invalidates downstream cached handles even when main file is unchanged', t => {
  const { catalog, file } = fixture(t)
  const opened = catalog.open('demo')
  const revision = catalog.revision('demo')
  writeFileSync(file + '-journal', 'synthetic temporary journal')
  assert.throws(() => catalog.revision('demo'), /SOURCE_NOT_PREPARED/)
  unlinkSync(file + '-journal')
  assert.notEqual(catalog.revision('demo'), revision)
  assert.ok(!opened.isOpen)
  assert.ok(catalog.open('demo').isOpen)
})

test('schema pages preserve full enumeration, filter outgoing relations, and verify continuation revisions', t => {
  const { catalog, file } = fixture(t)
  const db = new DatabaseSync(file)
  db.exec(Array.from({ length: 106 }, (_, i) => 'CREATE TABLE item_' + String(i).padStart(3,'0') + '(x TEXT REFERENCES contact(username))').join(';'))
  db.close()
  const page = catalog.schemaPage('demo')
  assert.equal(page.tables.length, 25)
  assert.equal(page.total_tables, 108)
  assert.equal(page.next_offset, 25)
  const prefix = 'ItEm_'
  const names = [], links = []
  let offset: number | null = 0
  while (offset !== null) {
    const next = catalog.schemaPage('demo', { table_prefix:prefix, limit:40, offset, revision:page.revision })
    assert.equal(next.matched_tables, 106)
    assert.equal(next.relation_scope, 'outgoing_from_page_tables')
    assert.deepEqual(next.relations.map(r => r.fromTable), next.tables.map(t => t.name))
    assert.ok(next.relations.every(r => r.toTable === 'contact'))
    names.push(...next.tables.map(r => r.name))
    links.push(...next.relations)
    offset = next.next_offset
  }
  assert.equal(new Set(names).size, 106)
  assert.equal(links.length, 106)
  assert.throws(() => catalog.schemaPage('demo', { limit:101 }), /INVALID_ARGUMENT/)
  assert.throws(() => catalog.schemaPage('demo', { revision:'previous' }), /CURSOR_STALE/)
  assert.equal(catalog.schemaPage('demo',{ table_prefix:'no-such-name' }).next_offset,null)
})
