import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { accountScope, personId } from '../shared/chat/ids'
import type { Freshness } from './contracts'
import { Catalog } from './prepared/catalog'
import { WechatReader } from './prepared/wechat'

export type RuntimeOptions = { manifest?: string; stateDir: string; exportDir?: string; account?: string; timezone?: string }
export function defaultStateDir(): string {
  return process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || homedir(), 'wechat-mcp')
    : join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'wechat-mcp')
}
function failure(code: string, message: string) { return Object.assign(new Error(message), { code }) }
export class McpRuntime {
  readonly timezone: string
  readonly catalog: Catalog
  readonly accountId: string
  readonly exportRoot: string
  private reader: WechatReader
  private signature = ''
  private sourceWarnings: Array<Record<string, unknown>> = []
  private revision = 0
  private listeners = new Set<() => void>()
  private closed = false
  private ambiguous: boolean

  constructor(readonly options: RuntimeOptions) {
    this.timezone = options.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    new Intl.DateTimeFormat('en', { timeZone: this.timezone })
    this.catalog = new Catalog(options.manifest)
    const sources = this.catalog.list('wechat')
    const accounts = new Set(sources.map(source => source.account).filter(Boolean))
    this.ambiguous = accounts.size > 1 && (!options.account || sources.some(source => !source.account))
    this.accountId = options.account || [...accounts][0] || 'prepared'
    this.reader = new WechatReader(this.catalog, this.accountId)
    this.exportRoot = resolve(options.exportDir || join(options.stateDir, 'exports'))
  }

  private check(signal?: AbortSignal) {
    if (this.closed || signal?.aborted) throw failure('CANCELLED', '操作已取消。')
    if (this.ambiguous) throw failure('ACCOUNT_REQUIRED', '请为每个微信源配置 account 并用 --account 选择其中一个。')
  }
  onInvalidate(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  async call<T = any>(method: string, payload: Record<string, any> = {}, signal?: AbortSignal): Promise<T> {
    this.check(signal)
    return this.reader.call(method, payload) as T
  }
  async ensureConnected(signal?: AbortSignal) {
    this.check(signal)
    const status = this.reader.status()
    if (!status.usable) throw failure('SOURCE_NOT_READY', '请提供受支持的已准备微信 SQLite 文件，并用 inspect_schema 检查表结构。')
    return { accountId: this.accountId, accountScope: accountScope(this.accountId), dataDir: '', mode: 'snapshot' as const }
  }
  async getFreshness(signal?: AbortSignal): Promise<Freshness> {
    this.check(signal)
    const versions = this.catalog.list('wechat').filter(source => !source.account || source.account === this.accountId).map(source => {
      try { return [source.id, this.catalog.revision(source.id)] }
      catch { return [source.id, null] }
    })
    const signature = createHash('sha256').update(JSON.stringify(versions)).digest('hex').slice(0, 24)
    if (this.signature !== signature) {
      const status = this.reader.status()
      const absent = [!status.hasContacts && 'contacts', !status.hasSessions && 'sessions', !status.messageShards && 'messages'].filter(Boolean)
      this.sourceWarnings = status.partial ? [{ code: 'PARTIAL_SOURCES', unavailable_sources: status.unavailable,
        missing_profiles: absent, message: '覆盖范围限于可读且已识别的清单数据。' }] : []
      this.signature = signature
      this.revision++
      for (const listener of this.listeners) listener()
    }
    return { mode: 'snapshot', queried_at: new Date().toISOString(), connection_id: signature, revision_start: this.revision,
      revision_end: this.revision, snapshot_id: signature, captured_at: null, consistency: 'per_database' }
  }
  warnings() { return this.sourceWarnings }
  async getStatus(signal?: AbortSignal) {
    try {
      const conn = await this.ensureConnected(signal)
      const freshness = await this.getFreshness(signal)
      const groups = await this.call('getGroupMemberCapabilities', {}, signal)
      const status = this.reader.status()
      const self = personId(conn.accountScope, conn.accountId)
      return { schema_version: '1', success: true, account: { id: conn.accountScope, self_id: self }, timezone: this.timezone,
        data: { state: status.partial ? 'degraded' : 'ready', configured_account: conn.accountScope, self, mode_selection_source: 'manifest',
          capabilities: { text: status.messageShards > 0, quotes: status.messageShards > 0, compact_messages: true, message_export: 'local_files', local_images: 'prepared_blobs', live: false,
            complete_group_members: groups.complete_group_members === true, voice_transcription: false, ocr: false }, recovery_actions: [] },
        coverage: null, freshness, warnings: this.warnings(), error: null }
    } catch (error: any) {
      const action = '检查 --manifest 和 --account，调用 list_sources 查看已授权源的状态。'
      return { schema_version: '1', success: false, account: null, timezone: this.timezone,
        data: { state: 'unconnected', recovery_actions: [action] }, coverage: null, warnings: [],
        freshness: { mode: 'unconnected', queried_at: new Date().toISOString(), connection_id: null, revision_start: null,
          revision_end: null, snapshot_id: null, captured_at: null, consistency: 'unknown' },
        error: { code: error?.code || 'SOURCE_UNAVAILABLE', message: '微信数据尚未就绪。', retryable: false, action } }
    }
  }
  async close() {
    if (this.closed) return
    this.closed = true
    this.reader.close()
    this.catalog.close()
    this.listeners.clear()
  }
}
