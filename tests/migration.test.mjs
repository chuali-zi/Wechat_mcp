import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'

const script = fileURLToPath(new URL('../scripts/migrate-config.mjs', import.meta.url))
for (const format of ['json', 'toml']) {
  test('side-by-side migration and guarded rollback of ' + format, t => {
    const root = mkdtempSync(join(tmpdir(), 'migration fixture '))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const source = join(root, 'legacy.' + format)
    const original = format === 'json'
      ? JSON.stringify({ mcpServers: { weflow: { command: 'old.cmd', args: ['--timezone', 'Asia/Shanghai'], env: { SECRET: 'synth-private' } }, other: { command: 'untouched' } } })
      : '[mcp_servers.weflow]\ncommand = "old.cmd"\nargs = ["--timezone", "Asia/Shanghai"]\n[mcp_servers.weflow.env]\nSECRET = "synth-private"\n'
    writeFileSync(source, original)
    mkdirSync(join(root, 'runtime'))
    mkdirSync(join(root, 'build', 'mcp'), { recursive: true })
    writeFileSync(join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'), '')
    writeFileSync(join(root, 'build', 'mcp', 'server.cjs'), '')
    const manifest = join(root, 'fixture.json')
    writeFileSync(manifest, '{"version":1,"sources":[]}')
    const out = join(root, 'new profile')
    const args = ['--source', source, '--manifest', manifest, '--bundle', root, '--out', out]
    const run = (args, code) => {
      const { stdout, stderr, status } = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
      assert.equal(status, code, stderr)
      for (const privateValue of [root, 'synth-private']) assert.ok(!(stdout + stderr).includes(privateValue))
      return stdout && JSON.parse(stdout)
    }
    assert.equal(run(args, 0).dry_run, true)
    assert.throws(() => readFileSync(join(out, 'migration.json')))
    run([...args, '--apply'], 0)
    const generated = join(out, 'client.' + format)
    const config = readFileSync(generated, 'utf8')
    assert.ok(!config.includes('synth-private'))
    const doc = format === 'json' ? JSON.parse(config) : parse(config)
    const reg = (doc.mcpServers ?? doc.mcp_servers)['wechat-mcp']
    assert.deepEqual(reg.args.slice(1), ['--manifest', manifest, '--timezone', 'Asia/Shanghai'])
    run([...args, '--apply'], 1)
    writeFileSync(generated, config + ' ')
    run(['--rollback', out], 1)
    assert.equal(readFileSync(generated, 'utf8'), config + ' ')
    writeFileSync(generated, config)
    run(['--rollback', out], 0)
    assert.throws(() => readFileSync(generated))
    assert.equal(readFileSync(source, 'utf8'), original)
    writeFileSync(source, 'synth-private broken')
    run(args, 1)
  })
}
