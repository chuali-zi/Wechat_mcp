// Package only the distributable build, lockfile-resolved production dependencies and licenses.
// Source snapshots, configuration files and local state are never included.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const version = '24.23.0'
const distributions = {
  'linux-x64': ['linux-x64.tar.xz', '2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369'],
  'win32-x64': ['win-x64.zip', '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772'],
}
const { values } = parseArgs({ options: {
  target: { type: 'string', default: process.platform + '-' + process.arch },
  out: { type: 'string' },
  'node-archive': { type: 'string' },
} })
const target = values.target
if (!Object.hasOwn(distributions, target)) throw Error('Supported targets: win32-x64 and linux-x64 (glibc).')
const windows = target === 'win32-x64'
const [suffix, expected] = distributions[target]
const project = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const out = resolve(values.out || join(root, 'release', 'wechat-mcp-' + project.version + '-' + target))
const binary = windows ? 'node.exe' : 'node'
const distRoot = 'node-v' + version + '-' + (windows ? 'win' : 'linux') + '-x64'
const archiveName = 'node-v' + version + '-' + suffix
const workspace = await mkdtemp(join(tmpdir(), 'wechat-mcp-pack-'))

function run(command, args, options = {}) {
  const child = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (child.error || child.status !== 0) throw Error(basename(command) + ' failed (exit ' + child.status + ').')
}

async function extractRuntime() {
  const archive = values['node-archive'] ? resolve(values['node-archive']) : join(workspace, archiveName)
  if (!values['node-archive']) {
    run('curl', ['--fail', '--location', '--silent', '--show-error', '--retry', '2', '--output', archive,
      'https://nodejs.org/dist/v' + version + '/' + archiveName])
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if (hash.digest('hex') !== expected) throw Error('Node distribution did not match the pinned SHA-256.')
  const exe = windows ? binary : 'bin/' + binary
  const members = [distRoot + '/' + exe, distRoot + '/LICENSE']
  if (windows && process.platform !== 'win32') run('unzip', ['-q', archive, ...members, '-d', workspace])
  else run('tar', ['-xf', archive, '-C', workspace, ...members])
  await mkdir(join(out, 'runtime'))
  await copyFile(join(workspace, distRoot, exe), join(out, 'runtime', binary))
  await copyFile(join(workspace, distRoot, 'LICENSE'), join(out, 'runtime', 'LICENSE'))
  if (!windows) await chmod(join(out, 'runtime', binary), 0o755)
}

async function installDependencies() {
  for (const name of ['package.json', 'package-lock.json']) await copyFile(join(root, name), join(out, name))
  const npm = [process.env.npm_execpath,
    resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
    resolve(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')].find(p => p && existsSync(p))
  if (!npm) throw Error('Invoke via npm run package:portable or install npm beside your build Node.')
  run(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--include=optional', '--no-audit', '--no-fund',
    '--bin-links=false', '--os=' + (windows ? 'win32' : 'linux'), '--cpu=x64', ...(!windows ? ['--libc=glibc'] : [])], { cwd: out })
  // sharp's native package must be present even on a cross-build.
  if (!existsSync(join(out, 'node_modules', '@img', 'sharp-' + target, 'package.json'))) throw Error('Target image codec is missing.')
  await mkdir(join(out, 'licenses'))
  await copyFile(join(root, 'node_modules/fzstd/LICENSE'), join(out, 'licenses/fzstd.txt'))
  const lock = JSON.parse(await readFile(join(out, 'package-lock.json'), 'utf8'))
  const lines = ['Package\tVersion\tLicense']
  for (const [name, info] of Object.entries(lock.packages)) {
    if (name && existsSync(join(out, name, 'package.json'))) lines.push([name, info.version, info.license || 'see package'].join('\t'))
  }
  lines.push(['fzstd (bundled)', lock.packages['node_modules/fzstd'].version, 'MIT'].join('\t'))
  await writeFile(join(out, 'licenses/packages.tsv'), lines.join('\n') + '\n')
}

let claimed = false
try {
  if (!existsSync(join(root, 'build/mcp/server.cjs'))) throw Error('Build the server first with npm run build:mcp.')
  await mkdir(dirname(out), { recursive: true })
  await mkdir(out)
  claimed = true
  await extractRuntime()
  await installDependencies()
  await mkdir(join(out, 'build/mcp'), { recursive: true })
  for (const name of ['server.cjs', 'heicDecodeWorker.cjs']) {
    await copyFile(join(root, 'build/mcp', name), join(out, 'build/mcp', name))
  }
  await mkdir(join(out, 'scripts'))
  await copyFile(join(root, 'scripts/migrate-config.mjs'), join(out, 'scripts/migrate-config.mjs'))
  for (const file of ['LICENSE', 'README.md']) await copyFile(join(root, file), join(out, file))
  await mkdir(join(out, 'docs'))
  for (const name of ['portable.md', 'sqlite-schema.md', 'local-writes.md', 'media.md', 'media-bench.md', 'benchmarks.md', 'hot-reload-bench.md', 'compatibility.md']) {
    await copyFile(join(root, 'docs', name), join(out, 'docs', name))
  }
  await cp(join(root, 'docs/licenses'), join(out, 'docs/licenses'), { recursive: true })
  await mkdir(join(out, '.github/workflows'), { recursive: true })
  await copyFile(join(root, '.github/workflows/portable.yml'), join(out, '.github/workflows/portable.yml'))
  const launcher = windows ? 'wechat-mcp.cmd' : 'wechat-mcp'
  const command = windows
    ? '@echo off\r\n"%~dp0runtime\\node.exe" "%~dp0build\\mcp\\server.cjs" %*\r\nexit /b %errorlevel%\r\n'
    : '#!/bin/sh\nbase=${0%/*}\nexec "$base/runtime/node" "$base/build/mcp/server.cjs" "$@"\n'
  await writeFile(join(out, launcher), command, { mode: 0o755 })
  await writeFile(join(out, 'distribution.json'), JSON.stringify({ name: project.name, version: project.version, target, node: version, archive: archiveName, sha256: expected }, null, 2) + '\n')
  console.log('Built ' + basename(out))
} catch (error) {
  if (claimed) await rm(out, { recursive: true, force: true })
  throw error
} finally {
  await rm(workspace, { recursive: true, force: true })
}
