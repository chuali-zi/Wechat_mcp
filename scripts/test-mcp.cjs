const { build } = require('esbuild')
const { readdirSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { spawnSync } = require('node:child_process')

async function main() {
  const root = resolve(__dirname, '..')
  const selected = process.argv[2]
  const tests = readdirSync(join(root, 'tests')).filter(name =>
    /\.test\.(?:ts|mjs)$/.test(name) && (!selected || name.includes(selected)))
  if (!tests.length) throw new Error('No matching tests')
  const outdir = join(root, 'build', 'mcp-tests')
  const ts = tests.filter(name => name.endsWith('.ts'))
  if (ts.length) await build({
    entryPoints: ts.map(name => join(root, 'tests', name)), outdir, outExtension: { '.js': '.cjs' },
    bundle: true, platform: 'node', format: 'cjs', target: 'node24', packages: 'external',
  })
  const files = tests.map(name => name.endsWith('.ts') ? join(outdir, name.replace(/\.ts$/, '.cjs')) : join(root, 'tests', name))
  const run = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
  process.exitCode = run.status ?? 1
}
main().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1 })
