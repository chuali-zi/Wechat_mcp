import type { Catalog } from './prepared/catalog'
import { QQReader, qqError as fail, foldQQ } from './prepared/qq'
import { randomBytes } from 'node:crypto'
import { TOOL_DEFINITIONS, argumentSchema, type ToolData } from './contracts'
import { validate } from './tools'
import type { CallToolResult } from './tools'

const descriptions: Record<string, string> = {
  get_status: 'Return availability of the supplied QQ message tables.',
  find_chats: 'List local chats with names, metadata, time filters and pagination. Creator and member filters are unsupported.',
  read_messages: 'Read normalized local QQ messages by chat and time with cursor pagination. Unknown and media elements are explicitly unresolved.',
  search_messages: 'Search literal terms in decoded QQ text, optionally filtering by chat, time, sender and type.',
}
const mirrors = ['get_status', 'find_chats', 'read_messages', 'search_messages']
export const QQ_TOOL_DEFINITIONS = TOOL_DEFINITIONS.filter(d => mirrors.includes(d.name)).map(d => ({
  ...d, name: `qq_${d.name}`, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, description: `QQ NT prepared SQLite history. ${descriptions[d.name]}`,
}))
type State = { tool: string; args: Record<string, any>; revision: string; touched: number; next?: string }
export class QQTools {
  private cursors = new Map<string, State>()
  private readonly retiredCursors = new Set<string>()
  private cursorRevision?: string
  private shutdown = new AbortController()
  private reader: QQReader
  constructor(private readonly catalog: Catalog, private timezone: string, private readonly syncManifest?: () => void) { this.reader = new QQReader(catalog) }
  close() { this.shutdown.abort(); this.cursors.clear(); this.retiredCursors.clear(); this.reader.clear() }
  private acceptRevision(revision: string) {
    if (this.cursorRevision === revision) return
    for (const token of this.cursors.keys()) this.retiredCursors.add(token)
    this.cursors.clear()
    while (this.retiredCursors.size > 256) this.retiredCursors.delete(this.retiredCursors.values().next().value!)
    this.cursorRevision = revision
  }
  async call(name: string, input: unknown, signal?: AbortSignal): Promise<CallToolResult> {
    const queriedAt = new Date().toISOString()
    const output: ToolData = { schema_version: '1', success: false, account: null, timezone: this.timezone, data: {}, coverage: null,
      freshness: { mode: 'unconnected', queried_at: queriedAt, connection_id: null, revision_start: null, revision_end: null,
        snapshot_id: null, captured_at: null, consistency: 'unknown' }, warnings: [], error: null }
    try {
      this.syncManifest?.()
      if (this.catalog.manifestStatus().state === 'blocked') fail('MANIFEST_INVALID')
      const generation = this.catalog.manifestGeneration('qq')
      const tool = name.replace(/^qq_/, '')
      const definition = QQ_TOOL_DEFINITIONS.find(d => d.name === name)
      if (!definition) fail('UNKNOWN_TOOL')
      if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_ARGUMENT')
      let args = input as Record<string, any>
      if (validate(args, argumentSchema(definition!.inputSchema, args))) fail('INVALID_ARGUMENT')
      let revision: string | undefined
      let resumed: State | undefined
      const now = Date.now()
      for (const [token, state] of this.cursors) if (now - state.touched > 600_000) this.cursors.delete(token)
      if (args.cursor) {
        if (this.retiredCursors.has(args.cursor)) fail('CURSOR_STALE')
        const state = this.cursors.get(args.cursor)
        if (!state || state.tool !== tool) fail('CURSOR_INVALID')
        resumed = state
        state!.touched = now; args = { ...state!.args }; revision = state!.revision
      } else {
        args = { ...args }
        // Reject unsupported semantics instead of silently returning incomplete matches.
        if (args.after_message || args.mentions || args.format === 'compact' || args.query?.fields?.some((f: string) => f !== 'text')) fail('QQ_OPTION_UNSUPPORTED')
        const end = args.range ? Date.parse(args.range.end) : Date.now()
        const begin = args.range ? Date.parse(args.range.start) : end - 86_400_000
        if (!Number.isFinite(begin) || !Number.isFinite(end) || begin > end) fail('INVALID_RANGE')
        args._begin = Math.ceil(begin / 1000); args._end = Math.ceil(end / 1000)
        if (args.created_since) {
          args._created_since = Date.parse(args.created_since) / 1000
          if (!Number.isFinite(args._created_since)) fail('INVALID_ARGUMENT')
        }
        if (args.active_since) {
          args._active_since = Date.parse(args.active_since) / 1000
          if (!Number.isFinite(args._active_since)) fail('INVALID_ARGUMENT')
        }
      }
      const reply = await this.reader.run(tool, args, revision, signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal)
      this.syncManifest?.()
      if (this.catalog.manifestStatus().state === 'blocked') fail('MANIFEST_INVALID')
      if (generation !== this.catalog.manifestGeneration('qq')) fail('CURSOR_STALE')
      this.acceptRevision(reply.revision)
      output.success = true; output.account = { id: `qq:${reply.uin}`, self_id: /^[1-9][0-9]*$/.test(reply.uin) ? `qq:${reply.uin}:person:${reply.uin}` : null }
      output.freshness = { ...output.freshness, mode: 'snapshot', connection_id: reply.revision, snapshot_id: reply.revision, consistency: 'per_database' }
      output.warnings = [{ code: 'QQ_LOCAL_HISTORY_ONLY', message: 'Only locally stored history. Media, quotes and unknown protobuf elements are unresolved; no complete roster or cloud history.' }]
      if (reply.omitted) output.warnings.push({ code: 'QQ_PARTIAL_SOURCES', omitted_sources: reply.omitted,
        message: 'Some supplied QQ files are unavailable or have an unknown schema. Inspect the source inventory.' })
      const { has_more: more, position, scanned, unresolved_elements_scanned: unresolved, ...data } = reply.data
      if (data.messages) data.messages = data.messages.map((m: any) => {
        const { timestamp, id, ...rest } = m
        return { ...rest, id, sent_at: new Date(timestamp * 1000).toISOString(), text_complete: m.parse_status === 'parsed', text_part: null, content_status: m.parse_status, mentions: [], quote: null, attachment: null, system_event: null }
      })
      if (data.chats) data.chats = data.chats.map((c: any) => ({ ...c, display_name: c.name,
        last_activity: new Date(c.last_active * 1000).toISOString(), last_active_at: new Date(c.last_active * 1000).toISOString(), created_at: c.created_at ? new Date(c.created_at * 1000).toISOString() : null, created_by: null, first_seen_at: c.first_seen ? new Date(c.first_seen * 1000).toISOString() : null, first_seen_source: c.first_seen ? 'earliest_local_message' : null, first_seen_confidence: c.first_seen ? 'observed' : null, has_local_messages: true }))
      if (tool === 'search_messages') {
        data.hits = data.messages.map((m: any) => ({ message_id: m.id, chat_id: m.chat_id, sender_id: m.sender_id,
          sent_at: m.sent_at, type: m.type, matched_fields: ['text'],
          matched_terms: args.query.terms.filter((term: string) => foldQQ(m.text).includes(foldQQ(term))),
          snippets: [{ field: 'text', text: m.text, offset: null }], context_anchor: m.id }))
      }
      output.data = data
      if (tool !== 'get_status') {
        let next: string | null = null
        if (more) {
          if (!resumed?.next && this.cursors.size >= 256) fail('QQ_CURSOR_LIMIT')
          next = resumed?.next || randomBytes(24).toString('base64url')
          if (resumed) resumed.next = next
          this.cursors.set(next, { tool, revision: reply.revision, touched: now,
            args: { ...args, ...(tool === 'find_chats' ? { _offset: position } : { _position: position }) } })
        }
        output.coverage = { requested_scope: { chat_ids: args.chat_ids, range: args.range || { start: new Date(args._begin * 1000).toISOString(), end: new Date(args._end * 1000).toISOString() } },
          progress: [{ scanned: scanned || 0 }], scope_progress: { selected_chats: args.chat_ids?.length || 0, completed_chats: more ? 0 : args.chat_ids?.length || 0, remaining_chats: more ? args.chat_ids?.length || 0 : 0 },
          scan_complete: !more, returned_count: (data.messages || data.chats || []).length, has_more: !!more, next_cursor: next,
          truncated: !!more, omissions: reply.omitted ? [{ code: 'QQ_PARTIAL_SOURCES', count: reply.omitted }] : [], unresolved_content: { elements: unresolved || 0 } }
      }
      // Search mirrors the WeChat hit shape; source messages are available through read_messages.
      if (tool === 'search_messages') delete data.messages
      if (args.max_chars && Array.from(JSON.stringify(output)).length > args.max_chars) fail('OUTPUT_BUDGET_TOO_SMALL')
    } catch (error: any) {
      output.success = false; output.data = {}; output.coverage = null
      const code: string = typeof error?.code === 'string' && /^(QQ_|SOURCE_|MANIFEST_|CATALOG_|CURSOR_|INVALID_|UNKNOWN_TOOL$|CANCELLED$|OUTPUT_BUDGET_TOO_SMALL$)[A-Z_]*$/.test(error.code) ? error.code : 'QQ_READ_FAILED'
      output.error = { code, message: code, retryable: ['QQ_SOURCE_BUSY', 'QQ_READ_TIMEOUT'].includes(code),
        action: code.startsWith('CURSOR_') ? 'Repeat the original query without cursor.' : 'Check the explicitly configured QQ SQLite sources and their supported schema.' }
    }
    return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output as unknown as Record<string, unknown>, ...(output.success ? {} : { isError: true }) }
  }
}
