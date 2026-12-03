import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const bundle = resolve(process.argv[2])
const machine = process.platform === 'win32' ? 'node.exe' : 'node'
const runtime = join(bundle, 'runtime', machine)
const entry = join(bundle, 'build', 'mcp', 'server.cjs')
const temp = mkdtempSync(join(tmpdir(), 'wechat portable fixture '))
const client = new Client({ name: 'portable-smoke', version: '2.0.1' })
try {
  const empty = join(temp, 'empty path')
  mkdirSync(empty)
  const env = {
    PATH: empty, HOME: temp, APPDATA: temp, LOCALAPPDATA: temp, USERPROFILE: temp,
    XDG_CONFIG_HOME: temp, XDG_DATA_HOME: temp, TEMP: temp, TMP: temp,
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
  }
  const db = new DatabaseSync(join(temp, 'source.db'))
  db.exec('CREATE TABLE contact (username TEXT PRIMARY KEY, nick_name TEXT)')
  db.close()
  const manifest = join(temp, 'fixture.json')
  const contacts = { id: 'contacts', platform: 'wechat', role: 'contact', account: 'fixture-owner', path: 'source.db' }
  function publish(sources) {
    const next = manifest + '.next'
    writeFileSync(next, JSON.stringify({ version: 1, sources }), { flag: 'wx' })
    renameSync(next, manifest)
  }
  publish([contacts])
  const args = ['--manifest', manifest, '--state-dir', join(temp, 'state'), '--print-config']
  // Use the POSIX launcher when possible. Windows MCP clients start the bundled exe directly.
  const print = process.platform === 'win32'
    ? spawnSync(runtime, [entry, ...args], { env, cwd: temp, encoding: 'utf8', timeout: 15000 })
    : spawnSync(join(bundle, 'wechat-mcp'), args, { env, cwd: temp, encoding: 'utf8', timeout: 15000 })
  assert.equal(print.status, 0, print.error?.message || print.stderr)
  const registration = JSON.parse(print.stdout).mcpServers['wechat-mcp']
  assert.equal(resolve(registration.command), runtime)
  assert.equal(resolve(registration.args[0]), entry)
  const transport = new StdioClientTransport({ ...registration, env, cwd: temp, stderr: 'pipe' })
  await client.connect(transport, { timeout: 15000 })
  const { tools } = await client.listTools()
  assert.ok(tools.some(tool => tool.name === 'inspect_schema'))
  const result = await client.callTool({ name: 'inspect_schema', arguments: { source_id: 'contacts' } })
  assert.equal(result.isError, undefined)
  assert.equal(result.structuredContent?.success, true)
  assert.ok(JSON.stringify(result.structuredContent.data).includes('nick_name'))
  // Publish a closed, versioned SQLite snapshot while the same packaged server is connected.
  const added = { ...contacts, id: 'new-contacts', path: 'new-contacts.db' }
  const incoming = new DatabaseSync(join(temp, added.path))
  try {
    incoming.exec("CREATE TABLE contact(username TEXT PRIMARY KEY); INSERT INTO contact VALUES('portable-fixture')")
  } finally { incoming.close() }
  publish([contacts, added])
  const query = { name: 'read_table_rows', arguments: { source_id: added.id, table: 'contact', columns: ['username'] } }
  const reloaded = await client.callTool(query)
  assert.equal(reloaded.structuredContent?.success, true)
  assert.deepEqual(reloaded.structuredContent.data.rows.map(row => row.values), [['portable-fixture']])
  publish([contacts])
  const revoked = await client.callTool(query)
  assert.equal(revoked.isError, true)
  assert.equal(revoked.structuredContent?.error?.code, 'SOURCE_UNKNOWN')
  const codec = spawnSync(runtime, ['-e', "require('heic-decode');require('sharp')({ create:{ width:1,height:1,channels:3,background:'black' } }).png().toBuffer().catch(() => { process.exitCode=1 })"],
    { env, cwd: bundle, encoding: 'utf8', timeout: 15000 })
  assert.equal(codec.status, 0, codec.error?.message || codec.stderr)
  console.log(JSON.stringify({ packaged_stdio: true, schema_verified: true, hot_reload_verified: true, available_tools: tools.length, path_entries_with_programs: 0, codecs_loaded: true }))
} finally {
  await client.close()
  rmSync(temp, { recursive: true, force: true })
}
