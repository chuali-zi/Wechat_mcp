import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { linkSync, writeFileSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse } from 'node:path'
import { Catalog } from '../mcp/prepared/catalog'
import { ensurePrivateDirectory, WriteTools } from '../mcp/prepared/writes'

test('private directory creation validates existing ancestors without trying to create the volume root', async t => {
  const root = mkdtempSync(join(tmpdir(), 'existing-volume-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fs = (await import('node:fs')).default
  const mkdir = fs.mkdirSync
  const volume = parse(root).root
  const calls: string[] = []
  t.mock.method(fs, 'mkdirSync', (path: string, options: { mode: number }) => {
    calls.push(path)
    if (path === volume) throw Object.assign(new Error('cannot create a volume root'), { code: 'EPERM' })
    return mkdir(path, options)
  })
  const leaf = join(root, 'private')
  ensurePrivateDirectory(leaf)
  ensurePrivateDirectory(leaf)
  assert.deepEqual(calls, [leaf])
})

function fixture(t: { after: (callback: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'mcp-writes-'))
  const sourceFile = join(root, 'prepared.sqlite')
  const state = join(root, 'state')
  const seed = new DatabaseSync(sourceFile)
  seed.exec(`CREATE TABLE cells(body TEXT, payload BLOB);
    INSERT INTO cells(rowid,body) VALUES(1,'alpha'),(2,'beta'),(9223372036854775807,'large-id');
    CREATE VIEW v AS SELECT * FROM cells;
    CREATE TRIGGER no_edits BEFORE UPDATE ON cells BEGIN SELECT RAISE(ABORT,'source is read only'); END;`)
  seed.close()
  const manifest = join(root, 'sources.json')
  writeFileSync(manifest, JSON.stringify({ version: 1, sources: [{ id: 'fixture', platform: 'wechat', path: sourceFile }] }))
  const catalog = new Catalog(manifest)
  const tools = new WriteTools(catalog, state)
  const call = (name: string, args: unknown) => {
    const result = tools.call(name, args)
    assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent))
    return result.structuredContent.data as Record<string, any>
  }
  const fails = (name: string, args: unknown, code?: string) => {
    const result = tools.call(name, args)
    assert.equal(result.isError, true)
    if (code) assert.equal((result.structuredContent.error as Record<string, unknown>).code, code)
    return result.structuredContent.error
  }
  const create = () => call('write_copy_export', { source_id: 'fixture', table: 'cells', column: 'body', rowids: ['1', '2', '9223372036854775807'] })
  t.after(() => { tools.close(); catalog.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, state, sourceFile, call, fails, catalog, create }
}
test('local notes replace tags atomically, paginate and delete', t => {
  const { call } = fixture(t)
  call('write_note_set', { record_id: 'a', note: 'synthetic note', tags: ['shared', 'old'] })
  call('write_note_set', { record_id: 'b', note: '', tags: ['shared'] })
  const first = call('write_note_list', { tag: 'shared', limit: 1 })
  assert.deepEqual(first.notes, [{ record_id: 'a', note: 'synthetic note', tags: ['old', 'shared'] }])
  assert.equal(first.has_more, true)
  assert.equal(call('write_note_list', { tag: 'shared', limit: 1, offset: 1 }).notes[0].record_id, 'b')
  call('write_note_set', { record_id: 'a', note: 'updated', tags: ['current'] })
  assert.deepEqual(call('write_note_list', { tag: 'old' }).notes, [])
  call('write_note_set', { record_id: 'b', note: '', tags: [] })
  assert.equal(call('write_note_list', {}).notes.length, 1)
})
test('snapshot export, read page, preview, apply, full backup and undo across restart', t => {
  const { state, sourceFile, call, fails, catalog, create } = fixture(t)
  const hash = () => createHash('sha256').update(readFileSync(sourceFile)).digest('hex')
  const before = hash()
  const { copy_id } = create()
  const pre = call('write_copy_preview', { copy_id, edits: [{ rowid: '1', text: 'changed' }, { rowid: '2', text: 'second' }] })
  assert.equal(pre.edits[0].previous, 'alpha')
  assert.equal(call('write_copy_read', { copy_id, limit: 1 }).rows[0].text, 'alpha')
  const { backup_id, relative_backup } = call('write_copy_apply', { copy_id, plan_id: pre.plan_id })
  fails('write_copy_apply', { copy_id, plan_id: pre.plan_id }, 'COPY_CONFLICT')
  assert.deepEqual(call('write_copy_read', { copy_id, limit: 1, offset: 2 }).rows.map((r: any) => ({ ...r })), [{ rowid: '9223372036854775807', text: 'large-id' }])
  const backup = new DatabaseSync(join(state, relative_backup), { readOnly: true })
  assert.deepEqual(backup.prepare('SELECT text FROM records ORDER BY source_rowid').all().map(r => r.text), ['alpha', 'beta', 'large-id'])
  backup.close()
  const restarted = new WriteTools(catalog, state)
  assert.equal(restarted.call('write_copy_rollback', { copy_id, backup_id }).isError, undefined)
  restarted.close()
  const restored = call('write_copy_read', { copy_id })
  assert.equal(restored.revision, 2)
  assert.deepEqual(restored.rows.map((r: any) => r.text), ['alpha', 'beta', 'large-id'])
  assert.equal(hash(), before)
  fails('write_copy_rollback', { copy_id, backup_id }, 'COPY_CONFLICT')
})
test('second replacement conflict rolls back earlier replacements and removes uncommitted backup', t => {
  const { state, call, fails, create } = fixture(t)
  const { copy_id, relative_file } = create()
  const plan = call('write_copy_preview', { copy_id, edits: [{ rowid: '1', text: 'edited' }, { rowid: '2', text: 'edited' }] })
  // Emulate a local SQLite editor modifying one row after preview, outside the MCP.
  const external = new DatabaseSync(join(state, relative_file))
  external.prepare('UPDATE records SET text=? WHERE source_rowid=2').run('external')
  external.close()
  fails('write_copy_apply', { copy_id, plan_id: plan.plan_id }, 'COPY_CONFLICT')
  const result = call('write_copy_read', { copy_id })
  assert.equal(result.revision, 0)
  assert.deepEqual(result.rows.slice(0, 2).map((r: any) => r.text), ['alpha', 'external'])
  assert.equal(readdirSync(join(state, 'writes-v2')).filter(n => n.startsWith('backup-')).length, 0)
})
test('plans, backup IDs and revisions are isolated by copy and reject stale undo', t => {
  const { call, fails, create } = fixture(t)
  const copy_id = create().copy_id
  const other = create().copy_id
  const preview = () => call('write_copy_preview', { copy_id, edits: [{ rowid: '1', text: 'edit' }] }).plan_id
  const p = preview(), stale = preview()
  fails('write_copy_apply', { copy_id: other, plan_id: p }, 'COPY_CONFLICT')
  const first = call('write_copy_apply', { copy_id, plan_id: p }).backup_id
  fails('write_copy_apply', { copy_id, plan_id: stale }, 'COPY_CONFLICT')
  const second = call('write_copy_apply', { copy_id, plan_id: preview() }).backup_id
  fails('write_copy_rollback', { copy_id: other, backup_id: second }, 'COPY_CONFLICT')
  fails('write_copy_rollback', { copy_id, backup_id: first }, 'COPY_CONFLICT')
  call('write_copy_rollback', { copy_id, backup_id: second })
  call('write_copy_rollback', { copy_id, backup_id: first })
  assert.equal(call('write_copy_read', { copy_id }).rows[0].text, 'alpha')
})
test('paths, SQL input, views, binary/oversize IDs and private diagnostic values are rejected', t => {
  const { state, sourceFile, call, fails, create, catalog } = fixture(t)
  const { copy_id, relative_file } = create()
  const exp = { source_id: 'fixture', table: 'cells', column: 'body', rowids: ['1'] }
  for (const extra of [{ rowids: ['01'] }, { rowids: ['9223372036854775808'] }, { table: 'v' }, { column: 'payload' },
    { rowids: ['1','1'] }, { table: 'cells"; DELETE FROM cells; --' }, { path: sourceFile }]) {
    fails('write_copy_export', { ...exp, ...extra }, 'INVALID_ARGUMENT')
  }
  fails('write_copy_read', { copy_id: '../prepared.sqlite' }, 'INVALID_ARGUMENT')
  const failure = fails('write_copy_export', { ...exp, source_id: 'private-unknown' })
  assert.doesNotMatch(JSON.stringify(failure), /fixture|private-unknown|private\/fixture/)
  assert.equal(new WriteTools(catalog).call('write_note_list', {}).isError, true)
  call('write_note_list', {})
  unlinkSync(join(state, relative_file))
  linkSync(sourceFile, join(state, relative_file))
  fails('write_copy_read', { copy_id }, 'UNSAFE_STATE')
})
test('symlinked state directories and WAL sidecars rejected', { skip: process.platform === 'win32' }, t => {
  const { root, state, call, fails, create, sourceFile, catalog } = fixture(t)
  const { copy_id, relative_file } = create()
  symlinkSync(sourceFile, join(state, relative_file + '-wal'))
  fails('write_copy_read', { copy_id }, 'UNSAFE_STATE')
  const realDir = join(root, 'private')
  mkdirSync(realDir, { mode: 0o700 })
  const alias = join(root, 'alias')
  symlinkSync(realDir, alias)
  const tools = new WriteTools(catalog, alias)
  assert.equal(tools.call('write_note_list', {}).isError, true)
  assert.deepEqual(readdirSync(realDir), [])
  assert.equal(call('write_note_list', {}).has_more, false)
})
test('a corrupt or replaced pre-edit backup never partially restores the copy', t => {
  const { state, call, fails, create } = fixture(t)
  const { copy_id } = create()
  const { plan_id } = call('write_copy_preview', { copy_id, edits: [{ rowid: '1', text: 'after edit' }] })
  const { backup_id, relative_backup } = call('write_copy_apply', { copy_id, plan_id })
  const damaged = new DatabaseSync(join(state, relative_backup))
  damaged.exec("DELETE FROM records WHERE source_rowid=2")
  damaged.close()
  fails('write_copy_rollback', { copy_id, backup_id }, 'BACKUP_INVALID')
  const current = call('write_copy_read', { copy_id })
  assert.equal(current.revision, 1)
  assert.deepEqual(current.rows.map((r: any) => r.text), ['after edit','beta','large-id'])
})
test('unfinished first-start and backup staging files are never adopted as active state', t => {
  const { state, call, create } = fixture(t)
  const { copy_id } = create()
  const root = join(state, 'writes-v2')
  const stagingDir = join(root, 'init-00000000-0000-4000-8000-000000000001')
  mkdirSync(stagingDir, { mode: 0o700 })
  const incomplete = new DatabaseSync(join(stagingDir, 'notes.sqlite'))
  incomplete.exec('CREATE TABLE interrupted(value TEXT)')
  incomplete.close()
  const unreferenced = new DatabaseSync(join(root, 'backup-00000000-0000-4000-8000-000000000002.sqlite'))
  unreferenced.close()
  call('write_note_set', { record_id: 'after-restart', note: 'ready', tags: [] })
  assert.equal(call('write_note_list', {}).notes.length, 1)
  assert.equal(call('write_copy_read', { copy_id }).latest_backup_id, null)
})
test('a killed SQLite writer leaves the preceding committed copy readable and editable', t => {
  const { state, call, create } = fixture(t)
  const { copy_id, relative_file } = create()
  const crashed = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size=2; PRAGMA cache_spill=1; BEGIN IMMEDIATE; UPDATE records SET text=hex(randomblob(32768))");
    process.kill(process.pid, 'SIGKILL');
  `, join(state, relative_file)], { timeout: 10000 })
  assert.ok(crashed.signal || crashed.status !== 0)
  assert.ok(statSync(join(state, relative_file + '-journal')).size > 512)
  const current = call('write_copy_read', { copy_id })
  assert.equal(current.revision, 0)
  assert.deepEqual(current.rows.map((r: any) => r.text), ['alpha','beta','large-id'])
  const { plan_id } = call('write_copy_preview', { copy_id, edits: [{ rowid: '1', text: 'recovered' }] })
  assert.equal(call('write_copy_apply', { copy_id, plan_id }).revision, 1)
})
test('schema admission reads SQLite metadata when the source contains similarly named tables', t => {
  const { call, fails, sourceFile } = fixture(t)
  const prep = new DatabaseSync(sourceFile)
  prep.exec(`CREATE TABLE pragma_table_list(name TEXT, type TEXT, wr INTEGER, schema TEXT);
    INSERT INTO pragma_table_list VALUES ('v','table',0,'main');
    CREATE TABLE pragma_table_xinfo(name TEXT, hidden INTEGER);
    CREATE TABLE "reader's cells"(body TEXT);
    INSERT INTO "reader's cells" VALUES ('synthetic');`)
  prep.close()
  const args = { source_id: 'fixture', column: 'body', rowids: ['1'] }
  fails('write_copy_export', { ...args, table: 'v' }, 'INVALID_ARGUMENT')
  assert.equal(call('write_copy_export', { ...args, table: "reader's cells" }).row_count, 1)
})
