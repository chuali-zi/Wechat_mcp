import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Catalog } from './catalog'

function invalid(): never {
  throw Object.assign(new Error('请选择已授权导出目录内的路径。'), { code: 'OUTPUT_PATH_INVALID' })
}
function within(root: string, file: string) {
  const rel = relative(root, file)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
/** Pin each directory below the explicitly configured export root. Reject links before creating children. */
export function exportDirectory(catalog: Catalog, configuredRoot: string, requested: string = configuredRoot, create = true) {
  if (!isAbsolute(requested)) invalid()
  const input = resolve(requested)
  let rootSpelling = resolve(configuredRoot)
  if (!within(rootSpelling, input)) {
    // Returned paths use the real root, e.g. a Windows 8.3 temp path expanded to its long name.
    try { rootSpelling = realpathSync.native(rootSpelling) } catch { invalid() }
    if (!within(rootSpelling, input)) invalid()
  }
  catalog.assertOutsideSources(configuredRoot)
  const walk = (dir: string, recursive: boolean) => {
    if (create) {
      try { mkdirSync(dir, { recursive, mode: 0o700 }) }
      catch (error: any) { if (error.code !== 'EEXIST') throw error }
    }
    if (!lstatSync(dir).isDirectory()) invalid()
    return realpathSync.native(dir)
  }
  let base = walk(configuredRoot, true)
  for (const part of relative(rootSpelling, input).split(sep).filter(Boolean)) {
    const next = join(base, part)
    base = walk(next, false)
    if (relative(next, base) !== '') invalid()
  }
  return base
}
export function referencesFile(catalog: Catalog, root: string, file: string) {
  if (!isAbsolute(file) || basename(file) !== 'references.jsonl' || !/^wechat-[\w-]{6}$/.test(basename(dirname(file)))) invalid()
  const parent = exportDirectory(catalog, root, dirname(file), false)
  const target = join(parent, 'references.jsonl')
  const info = lstatSync(target)
  if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 * 1024) invalid()
  return target
}
