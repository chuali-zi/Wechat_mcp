import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parse, stringify } from 'smol-toml'

const marker = 'wechat-mcp-client-registration-v1'
const receiptName = 'migration.json'
const digest = content => createHash('sha256').update(content).digest('hex')
const requireCondition = (ok, message) => {
  if (!ok) throw new MigrationError(message)
}
class MigrationError extends Error {}

async function rollback(directory) {
  const names = await readdir(directory)
  requireCondition((await lstat(directory)).isDirectory() && names.length === 2 && names.includes(receiptName),
    'Rollback requires the original migration directory containing only its two generated files.')
  const receiptPath = join(directory, receiptName)
  requireCondition((await lstat(receiptPath)).isFile(), 'Invalid migration receipt.')
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
  requireCondition(receipt.format === marker && ['client.json', 'client.toml'].includes(receipt.file), 'Invalid migration receipt.')
  const file = join(directory, receipt.file)
  requireCondition((await lstat(file)).isFile() && digest(await readFile(file)) === receipt.sha256,
    'Generated registration was edited. Keep it or remove it manually.')
  await unlink(file)
  await unlink(receiptPath)
  await rmdir(directory)
  return { rolled_back: true }
}

async function migrate(options) {
  const { source, bundle, manifest, out, server = 'weflow', apply } = options
  requireCondition([source, bundle, manifest, out].every(Boolean),
    'Usage: migrate-config.mjs --source FILE --bundle DIR --manifest FILE --out NEW_DIR [--server NAME] [--apply]; or --rollback DIR.')
  const format = extname(source).toLowerCase()
  requireCondition(['.json', '.toml'].includes(format), 'Use a legacy client JSON or TOML registration.')
  const sourceStat = await lstat(source)
  requireCondition(sourceStat.isFile() && sourceStat.size <= 16 * 1024 * 1024, 'Supply a regular client configuration file of at most 16 MiB.')
  const oldText = (await readFile(source, 'utf8')).replace(/^\uFEFF/, '')
  const oldDoc = format === '.json' ? JSON.parse(oldText) : parse(oldText)
  const group = format === '.json' ? 'mcpServers' : 'mcp_servers'
  requireCondition(oldDoc?.[group] && Object.hasOwn(oldDoc[group], server) && typeof oldDoc[group][server]?.command === 'string',
    'Selected stdio server is absent from the supplied client configuration.')
  const command = resolve(bundle, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node')
  const entry = resolve(bundle, 'build', 'mcp', 'server.cjs')
  for (const file of [command, entry, resolve(manifest)]) {
    requireCondition((await lstat(file)).isFile(), 'Supply an installed portable bundle and an existing prepared-source manifest.')
  }
  const args = [entry, '--manifest', resolve(manifest)]
  if (options['state-dir']) args.push('--state-dir', resolve(options['state-dir']))
  const oldArgs = oldDoc[group][server].args
  const offset = Array.isArray(oldArgs) ? oldArgs.lastIndexOf('--timezone') : -1
  const timezone = options.timezone ?? (offset >= 0 ? oldArgs[offset + 1] : undefined)
  if (timezone !== undefined || offset >= 0) {
    requireCondition(typeof timezone === 'string' && timezone.length > 0 && timezone.length < 256, 'Supply a valid --timezone override.')
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }) }
    catch { throw new MigrationError('Supply a valid --timezone override.') }
    args.push('--timezone', timezone)
  }
  const registration = { [group]: { 'wechat-mcp': { command, args } } }
  const content = format === '.json' ? JSON.stringify(registration, null, 2) + '\n' : stringify(registration) + '\n'
  const file = format === '.json' ? 'client.json' : 'client.toml'
  const directory = resolve(out)
  requireCondition((await lstat(dirname(directory))).isDirectory(), 'Create the parent directory first.')
  const occupied = await lstat(directory).catch(error => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  requireCondition(!occupied, 'Choose a new output directory.')
  if (!apply) return { dry_run: true, generated: [file, receiptName], source_unchanged: true }
  // Claim a previously absent directory. Never open a pre-existing destination for writing.
  await mkdir(directory, { mode: 0o700 })
  const created = []
  try {
    for (const [name, body] of [[file, content], [receiptName, JSON.stringify({ format: marker, file, sha256: digest(content) })]]) {
      const target = join(directory, name)
      await writeFile(target, body, { flag: 'wx', mode: 0o600 })
      created.push(target)
    }
  } catch (error) {
    for (const target of created) await unlink(target)
    await rmdir(directory)
    throw error
  }
  return { created: [file, receiptName], source_unchanged: true }
}

try {
  const options = Object.fromEntries(['source', 'bundle', 'manifest', 'state-dir', 'timezone', 'out', 'server', 'rollback'].map(name => [name, { type: 'string' }]))
  const { values } = parseArgs({ options: { ...options, apply: { type: 'boolean' } } })
  requireCondition(!values.rollback || Object.keys(values).length === 1, 'Run rollback separately from migration.')
  const result = values.rollback ? await rollback(resolve(values.rollback)) : await migrate(values)
  console.log(JSON.stringify(result))
} catch (error) {
  // A parser or filesystem error may include credentials, source text, or a personal path.
  console.error(error instanceof MigrationError ? error.message : 'Migration failed. Check input format, required files, permissions and destination.')
  process.exitCode = 1
}
