import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Catalog } from '../mcp/prepared/catalog'
import { exportDirectory, referencesFile } from '../mcp/prepared/outputs'

test('export roots confine output and reference restores', t => {
  const root = mkdtempSync(join(tmpdir(), 'output-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dest = join(root, 'dest'), outside = join(root, 'other'), catalog = new Catalog()
  mkdirSync(outside)
  const output = exportDirectory(catalog, dest, join(dest, 'nested', 'wechat-uG3lp1'))
  const refs = join(output, 'references.jsonl')
  writeFileSync(refs, '')
  assert.equal(referencesFile(catalog, dest, refs), refs)
  assert.throws(() => exportDirectory(catalog, dest, outside), { code: 'OUTPUT_PATH_INVALID' })
  assert.throws(() => referencesFile(catalog, dest, join(outside, 'private.txt')), { code: 'OUTPUT_PATH_INVALID' })
  symlinkSync(outside, join(dest, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => exportDirectory(catalog, dest, join(dest, 'redirect', 'child')), { code: 'OUTPUT_PATH_INVALID' })
  linkSync(refs, join(outside, 'linked'))
  assert.throws(() => referencesFile(catalog, dest, refs), { code: 'OUTPUT_PATH_INVALID' })
})

test('a returned canonical reference can be reopened under an operator-provided root alias', t => {
  const root = mkdtempSync(join(tmpdir(), 'output-alias-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const actual = join(root, 'actual')
  const alias = join(root, 'alias')
  mkdirSync(actual)
  symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const configured = join(alias, 'exports')
  const catalog = new Catalog()
  const output = exportDirectory(catalog, configured, join(configured, 'wechat-uG3lp1'))
  const file = join(output, 'references.jsonl')
  writeFileSync(file, '')
  assert.equal(referencesFile(catalog, configured, file), file)
  assert.throws(() => exportDirectory(catalog, configured, join(actual, 'outside')), { code: 'OUTPUT_PATH_INVALID' })
})
