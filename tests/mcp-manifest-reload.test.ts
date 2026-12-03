import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Catalog } from '../mcp/prepared/catalog'

const wx = { id: 'wx', platform: 'wechat', account: 'fixture', path: 'wx.db' }
const qq = { id: 'qq', platform: 'qq', account: 'qq', path: 'qq.db' }
const names = { 'qq:qq:private:42': 'fixture-alias', 'qq:qq:group:17': 'fixture-group' }

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'prepared-manifest-'))
  const manifest = join(dir, 'authorized-manifest.json')
  for (const name of ['wx.db', 'qq.db', 'new.db']) {
    const db = new DatabaseSync(join(dir, name))
    db.exec('CREATE TABLE fixture(value INTEGER); INSERT INTO fixture VALUES(1),(2)')
    db.close()
  }
  const publish = (content: string) => {
    writeFileSync(manifest + '.next', content)
    renameSync(manifest + '.next', manifest)
  }
  const save = (...sources: unknown[]) => publish(JSON.stringify({ version: 1, sources }))
  save(wx, { ...qq, chat_names: names })
  const catalog = new Catalog(manifest)
  t.after(() => { catalog.close(); rmSync(dir, { recursive: true, force: true }) })
  return { catalog, save, publish, manifest, dir }
}

test('reordered grants, reordered QQ overrides and identical saves keep both handles, revisions and schema pages', t => {
  const { catalog, save } = fixture(t)
  const handle = catalog.open('wx'), inventory = catalog.schema('wx'), qqRevision = catalog.revision('qq')
  const before = catalog.manifestStatus().generation
  save({ ...qq, chat_names: Object.fromEntries(Object.entries(names).reverse()) }, wx)
  assert.equal(catalog.probeManifest(), true)
  const result = catalog.refreshManifest()
  assert.deepEqual(result, { state: 'ready', generation: before, added: 0, updated: 0, removed: 0 })
  assert.deepEqual(catalog.list().map(s => s.id), ['wx', 'qq'])
  assert.equal(catalog.open('wx'), handle)
  assert.equal(catalog.schema('wx'), inventory)
  assert.equal(catalog.revision('qq'), qqRevision)
  assert.equal(catalog.probeManifest(), false)
  assert.deepEqual(catalog.refreshManifest(true), result)
})

test('grants reconcile atomically, scope epochs reflect metadata changes, and removed aliases cannot replay their revisions', t => {
  const { catalog, save } = fixture(t)
  const wxHandle = catalog.open('wx'), qqHandle = catalog.open('qq')
  const wxRevision = catalog.revision('wx'), oldQQ = catalog.revision('qq')
  const wxGeneration = catalog.manifestGeneration('wechat'), qqGeneration = catalog.manifestGeneration('qq')
  save({ ...qq, chat_names: { ...names, 'qq:qq:private:42': 'new-label' } }, wx)
  const updated = catalog.refreshManifest()
  assert.deepEqual([updated.added, updated.updated, updated.removed], [0, 1, 0])
  assert.equal(catalog.manifestGeneration('wechat'), wxGeneration)
  assert.notEqual(catalog.manifestGeneration('qq'), qqGeneration)
  assert.equal(catalog.revision('wx'), wxRevision)
  assert.equal(catalog.open('qq'), qqHandle)
  assert.notEqual(catalog.revision('qq'), oldQQ)
  assert.equal(catalog.list('qq')[0].chat_names?.['qq:qq:private:42'], 'new-label')
  const qqNext = catalog.revision('qq')
  save({ ...wx, role: 'messages' }, { id: 'more', platform: 'wechat', path: 'new.db' })
  const changed = catalog.refreshManifest()
  assert.deepEqual([changed.added, changed.updated, changed.removed], [1, 1, 1])
  assert.equal(wxHandle.isOpen, false)
  assert.equal(qqHandle.isOpen, false)
  assert.notEqual(catalog.revision('wx'), wxRevision)
  assert.throws(() => catalog.open('qq'), /SOURCE_UNKNOWN/)
  save(qq)
  catalog.refreshManifest()
  assert.notEqual(catalog.revision('qq'), qqNext)
  assert.throws(() => catalog.schemaPage('qq', { revision: qqNext }), /CURSOR_STALE/)
})

test('partial, duplicate and missing manifests revoke all reads; repairs in the same process issue fresh grants', t => {
  const { catalog, save, publish, dir, manifest } = fixture(t)
  const handle = catalog.open('wx'), previous = catalog.revision('wx')
  const iter = handle.prepare('SELECT value FROM fixture').iterate()
  iter.next()
  publish('{"local_private_fragment')
  const blocked = catalog.refreshManifest()
  assert.deepEqual([blocked.state, blocked.error, blocked.removed], ['blocked', 'MANIFEST_INVALID', 2])
  assert.equal(handle.isOpen, false)
  assert.throws(() => iter.next())
  assert.deepEqual(catalog.list(), [])
  assert.throws(() => catalog.revision('wx'), /SOURCE_UNKNOWN/)
  assert.throws(() => catalog.assertOutsideSources(dir), /STATE_OVERLAPS_SOURCE/)
  assert.doesNotMatch(JSON.stringify(blocked), /local_private_fragment|\.db|authorized-manifest/)
  assert.equal(catalog.probeManifest(), false)
  save(wx, wx)
  assert.equal(catalog.refreshManifest().state, 'blocked')
  assert.deepEqual(catalog.list(), [])
  rmSync(manifest)
  assert.equal(catalog.refreshManifest().state, 'blocked')
  save(wx)
  assert.equal(catalog.refreshManifest().state, 'ready')
  assert.notEqual(catalog.revision('wx'), previous)
  assert.equal(catalog.open('wx').prepare('SELECT count(*) n FROM fixture').get()?.n, 2)
})

test('invalid-at-start or missing-at-start is recoverable only on the explicit manifest path', t => {
  const { manifest, save, publish } = fixture(t)
  rmSync(manifest)
  assert.throws(() => new Catalog(manifest), /MANIFEST_INVALID/)
  const catalog = new Catalog(manifest, { recoverInvalid: true })
  t.after(() => catalog.close())
  assert.equal(catalog.manifestStatus().state, 'blocked')
  publish('{"version":999,"sources":[]}')
  assert.equal(catalog.refreshManifest().state, 'blocked')
  save(wx)
  assert.equal(catalog.refreshManifest().state, 'ready')
  assert.deepEqual(catalog.list().map(s => s.id), ['wx'])
  const empty = new Catalog()
  assert.equal(empty.probeManifest(), false)
  assert.equal(empty.refreshManifest(true).state, 'unconfigured')
})

test('a replaced grant path receiving identical SQLite bytes cannot reuse a continuation', t => {
  const { dir, catalog, save } = fixture(t)
  const before = catalog.revision('wx')
  const open = catalog.open('wx')
  linkSync(join(dir, 'wx.db'), join(dir, 'alias.db'))
  save({ ...wx, path: 'alias.db' })
  assert.equal(catalog.refreshManifest().updated, 1)
  assert.equal(open.isOpen, false)
  assert.notEqual(catalog.revision('wx'), before)
})

test('configured authorization paths stay pinned across directory symlink or junction retargeting', t => {
  const { dir } = fixture(t)
  const first = join(dir, 'first'), other = join(dir, 'other')
  mkdirSync(first)
  mkdirSync(other)
  const type = process.platform === 'win32' ? 'junction' : 'dir'
  const alias = join(dir, 'selected'), aliasManifest = join(alias, 'manifest.json')
  const firstManifest = join(first, 'manifest.json')
  const save = (file: string, sources: unknown[]) => writeFileSync(file, JSON.stringify({version:1,sources}))
  const published = { ...wx, path: join(dir, 'wx.db') }
  save(firstManifest, [published])
  save(join(other, 'manifest.json'), [])
  symlinkSync(first, alias, type)
  const catalog = new Catalog(aliasManifest)
  t.after(() => catalog.close())
  const open = catalog.open('wx')
  rmSync(alias)
  symlinkSync(other, alias, type)
  assert.equal(catalog.probeManifest(), true)
  assert.equal(catalog.refreshManifest().state, 'blocked')
  assert.equal(open.isOpen, false)
  assert.deepEqual(catalog.list(), [])
  rmSync(alias)
  symlinkSync(first, alias, type)
  assert.equal(catalog.refreshManifest().state, 'ready')

  const sourceAlias = join(dir, 'prepared')
  symlinkSync(other, sourceAlias, type)
  linkSync(join(dir, 'wx.db'), join(other, 'payload.db'))
  linkSync(join(dir, 'new.db'), join(first, 'payload.db'))
  save(firstManifest, [{ ...wx, path: join(sourceAlias, 'payload.db') }])
  assert.equal(catalog.refreshManifest().state, 'ready')
  rmSync(sourceAlias)
  symlinkSync(first, sourceAlias, type)
  assert.equal(catalog.refreshManifest(true).state, 'blocked')
  assert.throws(() => catalog.assertOutsideSources(other), /STATE_OVERLAPS_SOURCE/)
  save(firstManifest, [published])
  assert.equal(catalog.refreshManifest().state, 'ready')
})

test('a temporary sharing error recovers on the next request without an extra save', async t => {
  const { catalog, manifest, save } = fixture(t)
  const fs = (await import('node:fs')).default
  const open = fs.openSync
  // The catalog opens the canonical path. Windows TEMP may use a short name.
  const pinnedManifest = fs.realpathSync.native(manifest)
  let sharingFailures = 0
  save(wx)
  const mock = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === pinnedManifest) {
      sharingFailures++
      throw Object.assign(new Error('synthetic sharing failure'), { code: 'EBUSY' })
    }
    return open(...args)
  })
  assert.equal(catalog.refreshManifest().state, 'blocked')
  assert.equal(sharingFailures, 1)
  assert.deepEqual(catalog.list(), [])
  mock.mock.restore()
  assert.equal(catalog.probeManifest(), true)
  assert.equal(catalog.refreshManifest().state, 'ready')
  assert.deepEqual(catalog.list().map(source => source.id), ['wx'])
  assert.equal(catalog.probeManifest(), false)
})
