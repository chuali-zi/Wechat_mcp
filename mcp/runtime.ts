import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as yieldToClient } from 'node:timers/promises'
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
function stale() { return failure('CURSOR_STALE', '读取期间数据源发生变化，请重新查询。') }
type View = { snapshot: ReturnType<WechatReader['snapshot']>; signature: string }
type ReadScope = { reader: WechatReader; generation: number; checkedAt: number; view?: View }

export class McpRuntime {
  readonly timezone: string
  readonly catalog: Catalog
  readonly exportRoot: string
  private reader: WechatReader
  private selectedAccount = 'prepared'
  private generation = -1
  private readonly scope = new AsyncLocalStorage<ReadScope>()
  private signature = ''
  private sourceWarnings: Array<Record<string, unknown>> = []
  private revision = 0
  private listeners = new Set<() => void>()
  private closed = false
  private ambiguous = false

  constructor(readonly options: RuntimeOptions) {
    this.timezone = options.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    new Intl.DateTimeFormat('en', { timeZone: this.timezone })
    this.catalog = new Catalog(options.manifest, { recoverInvalid: true })
    this.exportRoot = resolve(options.exportDir || join(options.stateDir, 'exports'))
    this.reader = new WechatReader(this.catalog, this.selectedAccount)
    this.selectAccount()
  }

  get accountId() { return this.selectedAccount }

  private selectAccount() {
    const generation = this.catalog.manifestGeneration('wechat')
    if (generation === this.generation) return
    const sources = this.catalog.list('wechat')
    const accounts = new Set(sources.map(source => source.account).filter(Boolean))
    const account = this.options.account || [...accounts][0] || 'prepared'
    this.ambiguous = accounts.size > 1 && (!this.options.account || sources.some(source => !source.account))
    if (account !== this.selectedAccount) {
      this.reader.close()
      this.selectedAccount = account
      this.reader = new WechatReader(this.catalog, account)
    }
    this.generation = generation
  }
  syncManifest(force = false) {
    const status = force || this.catalog.probeManifest() ? this.catalog.refreshManifest(force) : this.catalog.manifestStatus()
    this.selectAccount()
    return status
  }
  /** Each attempt gets a private view, including retries and concurrent requests. */
  withRead<T>(run: () => Promise<T>): Promise<T> {
    this.syncManifest()
    return this.scope.run({ reader: this.reader, generation: this.generation, checkedAt: performance.now() }, run)
  }
  private check(signal?: AbortSignal) {
    if (this.closed || signal?.aborted) throw failure('CANCELLED', '操作已取消。')
    if (this.catalog.manifestStatus().state === 'blocked') throw failure('MANIFEST_INVALID', '清单不可读取。修复原清单后重试。')
    const scope = this.scope.getStore()
    if (scope && this.generation !== scope.generation) throw stale()
    if (this.ambiguous) throw failure('ACCOUNT_REQUIRED', '请为每个微信源配置 account 并用 --account 选择其中一个。')
  }
  onInvalidate(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private readView(verify = false): View {
    const scope = this.scope.getStore()
    if (scope?.view && !verify) return scope.view
    const snapshot = this.reader.snapshot()
    const assets = this.catalog.list('wechat').filter(s => s.role === 'assets' && (!s.account || s.account === this.accountId)).map(s => {
      try { return [s.id, this.catalog.revision(s.id)] } catch { return [s.id, null] }
    })
    const signature = createHash('sha256').update(JSON.stringify([this.accountId, snapshot.revision, assets])).digest('hex').slice(0, 24)
    if (signature !== this.signature) {
      const status = this.reader.status(snapshot)
      const absent = [!status.hasContacts && 'contacts', !status.hasSessions && 'sessions', !status.messageShards && 'messages'].filter(Boolean)
      this.sourceWarnings = status.partial ? [{ code: 'PARTIAL_SOURCES', unavailable_sources: status.unavailable,
        missing_profiles: absent, message: '覆盖范围限于可读且已识别的清单数据。' }] : []
      this.signature = signature
      this.revision++
      for (const listener of this.listeners) listener()
    }
    if (scope?.view && scope.view.signature !== signature) throw stale()
    const view = { snapshot, signature }
    if (scope) { scope.view = view; scope.checkedAt = performance.now() }
    return view
  }
  async call<T = any>(method: string, payload: Record<string, any> = {}, signal?: AbortSignal): Promise<T> {
    // Cleanup must still be possible when the underlying grants have changed.
    // A cursor belongs to its original reader, which closes all cursors on account switch.
    const scope = this.scope.getStore()
    if (method === 'closeMessageCursor') return (scope?.reader || this.reader).call(method, payload) as T
    this.check(signal)
    if (scope?.view && performance.now() - scope.checkedAt > 100) {
      await yieldToClient()
      this.syncManifest()
      this.check(signal)
      this.readView(true)
    }
    return this.reader.call(method, payload, this.readView().snapshot) as T
  }
  async ensureConnected(signal?: AbortSignal) {
    this.check(signal)
    const status = this.reader.status(this.readView().snapshot)
    if (!status.usable) throw failure('SOURCE_NOT_READY', '请提供受支持的已准备微信 SQLite 文件，并用 inspect_schema 检查表结构。')
    return { accountId: this.accountId, accountScope: accountScope(this.accountId), dataDir: '', mode: 'snapshot' as const }
  }
  async getFreshness(signal?: AbortSignal, verify = false): Promise<Freshness> {
    if (verify) this.syncManifest()
    this.check(signal)
    const { signature } = this.readView(verify)
    return { mode: 'snapshot', queried_at: new Date().toISOString(), connection_id: signature, revision_start: this.revision,
      revision_end: this.revision, snapshot_id: signature, captured_at: null, consistency: 'per_database' }
  }
  warnings() { return this.sourceWarnings }
  async getStatus(signal?: AbortSignal) {
    try {
      const conn = await this.ensureConnected(signal)
      const groups = await this.call('getGroupMemberCapabilities', {}, signal)
      const freshness = await this.getFreshness(signal, true)
      const status = this.reader.status(this.readView().snapshot)
      const self = personId(conn.accountScope, conn.accountId)
      return { schema_version: '1', success: true, account: { id: conn.accountScope, self_id: self }, timezone: this.timezone,
        data: { state: status.partial ? 'degraded' : 'ready', configured_account: conn.accountScope, self, mode_selection_source: 'manifest',
          capabilities: { text: status.messageShards > 0, quotes: status.messageShards > 0, compact_messages: true, message_export: 'local_files', local_images: 'prepared_blobs', live: false,
            attachment_listing: status.messageShards > 0, attachment_text: 'prepared_utf8', attachment_text_search: 'selected_files',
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
    this.scope.disable()
  }
}
