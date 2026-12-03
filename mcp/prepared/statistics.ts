import { setImmediate as yieldToClient } from 'node:timers/promises'
import { decodeChatId, personId } from '../../shared/chat/ids'
import { timeRange, verifiedFreshness, type Runtime } from '../query'

const rowCeiling = 100_000
const byteCeiling = 512 * 1024
const string = { type: 'string', minLength: 1 }
const date = { type: 'string', format: 'date-time' }
export const statisticsTool = {
  name: 'get_chat_statistics',
  description: '统计明确选定的微信会话和半开时间范围。按会话及合计返回收发、原始类型、发送者、文本 Unicode 字符数、特殊消息、首末时间，以及指定时区的年/月/日/小时/星期分布。年份仅限本次范围。超出资源限制请缩小范围。',
  inputSchema: { type: 'object' as const, required: ['chat_ids', 'range'], additionalProperties: false, properties: {
    chat_ids: { type: 'array', minItems: 1, maxItems: 5, items: string },
    range: { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: date, end: date } },
    timezone: string,
    max_messages: { type: 'integer', minimum: 1, maximum: rowCeiling, description: '整次查询允许扫描的消息数，默认 100000。超过上限返回错误。' },
  } },
}
type Counts = Record<string, number>
const counts = (): Counts => Object.create(null)
function empty() {
  return { total_messages: 0, sent_messages: 0, received_messages: 0, unknown_sender: 0,
    first_timestamp: null as number | null, last_timestamp: null as number | null,
    type_counts: counts(), sender_counts: counts(), year_counts: counts(), month_counts: counts(), date_counts: counts(),
    hour_counts: counts(), weekday_counts: counts(), sent_date_counts: counts(), text_characters: 0,
    voice_messages: 0, image_messages: 0, video_messages: 0, emoji_messages: 0, file_messages: 0,
    call_messages: 0, transfer_messages: 0, red_packet_messages: 0 }
}
type Stats = ReturnType<typeof empty>
type Special = 'file_messages' | 'transfer_messages' | 'red_packet_messages' | 'voice_messages' | 'image_messages' | 'video_messages' | 'emoji_messages' | 'call_messages'
const byType = new Map<number, Special>([[34, 'voice_messages'], [3, 'image_messages'], [43, 'video_messages'], [62, 'video_messages'], [47, 'emoji_messages'], [50, 'call_messages']])
const byAppType = new Map<number, Special>([[6, 'file_messages'], [2000, 'transfer_messages'], [2001, 'red_packet_messages']])
function error(code: string, message: string) { return Object.assign(new Error(message), { code }) }
function tooLarge() { return error('STATISTICS_LIMIT', '结果超过统计资源上限，请缩小会话或时间范围。') }
function calendar(timezone: string) {
  try { return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    weekday: 'short', calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
  }) } catch { throw error('INVALID_TIMEZONE', '请输入有效的 IANA 时区。') }
}
function finish(stats: Stats) {
  return { ...stats, distinct_senders: Object.keys(stats.sender_counts).length,
    available_years_in_range: Object.keys(stats.year_counts).map(Number).sort((a, b) => b - a) }
}

export async function chatStatistics(runtime: Runtime, args: Record<string, any>, signal?: AbortSignal) {
  if (!Array.isArray(args.chat_ids) || args.chat_ids.length < 1 || args.chat_ids.length > 5 || new Set(args.chat_ids).size !== args.chat_ids.length || !args.range) {
    throw error('INVALID_ARGUMENT', '统计需要一个明确范围和一至五个互不重复的会话 ID。')
  }
  const limit = args.max_messages ?? rowCeiling
  if (!Number.isInteger(limit) || limit < 1 || limit > rowCeiling) throw error('INVALID_ARGUMENT', '统计消息上限无效。')
  const range = timeRange(args.range, new Date()), timezone = args.timezone ?? runtime.timezone
  const formatter = calendar(timezone)
  const conn = await runtime.ensureConnected(signal), start = await runtime.getFreshness(signal)
  const total = empty(), chats: Record<string, ReturnType<typeof finish>> = Object.create(null)
  const senders = new Map<string, string>()
  let remainingKeys = 12_000
  const deadline = Date.now() + 30_000
  function check() {
    if (signal?.aborted) throw error('CANCELLED', '统计已取消。')
    if (Date.now() > deadline) throw tooLarge()
  }
  function increment(map: Counts, key: string) {
    if (map[key] === undefined && --remainingKeys < 0) throw tooLarge()
    map[key] = (map[key] || 0) + 1
  }
  function add(row: Record<string, any>, perChat: Stats) {
    if (total.total_messages >= limit) throw tooLarge()
    const stamp = Number(row.create_time), code = BigInt(row.local_type)
    const parts = Object.fromEntries(formatter.formatToParts(stamp * 1000).map(part => [part.type, part.value]))
    const month = parts.year + '-' + parts.month, day = month + '-' + parts.day
    const basic = Number(code & 65535n)
    const body = String(row.message_content ?? '')
    let special = byType.get(basic), characters = 0
    if (basic === 49) special = byAppType.get(Number(code >> 32n) || Number(/<type>\s*(\d+)\s*<\/type>/i.exec(body)?.[1]))
    if (basic === 1) for (const _ of body) characters++
    const raw = String(row.sender_username || '')
    const sender = raw ? senders.get(raw) || personId(conn.accountScope, raw) : null
    if (sender) senders.set(raw, sender)
    for (const stats of [perChat, total]) {
      stats.total_messages++
      stats.text_characters += characters
      if (!sender) stats.unknown_sender++
      else {
        increment(stats.sender_counts, sender)
        if (row.computed_is_send) { stats.sent_messages++; increment(stats.sent_date_counts, day) }
        else stats.received_messages++
      }
      if (special) stats[special]++
      increment(stats.type_counts, String(code))
      increment(stats.year_counts, parts.year)
      increment(stats.month_counts, month)
      increment(stats.date_counts, day)
      increment(stats.hour_counts, parts.hour)
      increment(stats.weekday_counts, parts.weekday)
      stats.first_timestamp = stats.first_timestamp === null ? stamp : Math.min(stats.first_timestamp, stamp)
      stats.last_timestamp = stats.last_timestamp === null ? stamp : Math.max(stats.last_timestamp, stamp)
    }
  }
  for (const id of args.chat_ids) {
    check()
    let sessionId: string
    try { sessionId = decodeChatId(id, conn.accountScope) } catch { throw error('INVALID_ARGUMENT', '会话标识不属于当前账号。') }
    const entry = empty()
    if (range.finish >= range.begin) {
      const { cursor } = await runtime.call('openMessageCursor', { sessionId, beginTimestamp: range.begin, endTimestamp: range.finish, boundedRange: true, batchSize: 128, ascending: true }, signal)
      try {
        while (true) {
          check()
          const page = await runtime.call('fetchMessageBatch', { cursor }, signal)
          if (!page.success || !Array.isArray(page.rows)) throw error('READ_FAILED', '无法完成本地统计。')
          for (const row of page.rows) add(row, entry)
          if (!page.hasMore) break
          await yieldToClient()
        }
      } finally { await runtime.call('closeMessageCursor', { cursor }).catch(() => undefined) }
    }
    chats[id] = finish(entry)
  }
  check()
  const freshness = await verifiedFreshness(runtime, start, signal)
  const sourceWarnings = runtime.warnings?.() ?? []
  const result = { scope: { chat_ids: args.chat_ids, start: range.start, end_exclusive: range.end, timezone },
    scan_complete: !sourceWarnings.length, source_warnings: sourceWarnings, freshness, chats, totals: finish(total) }
  if (Buffer.byteLength(JSON.stringify(result)) > byteCeiling) throw tooLarge()
  return result
}
