import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatStatistics } from '../mcp/prepared/statistics'
import { chatId, personId } from '../shared/chat/ids'
import type { Freshness } from '../mcp/contracts'

const chats = ['alpha', 'beta'].map(session => chatId('scope', session))
const start = Date.parse('2025-01-01T03:00:00Z') / 1000
const end = start + 5 * 3600
const scope = { chat_ids: chats, timezone: 'America/New_York', range: { start: new Date(start * 1000).toISOString(), end: new Date(end * 1000).toISOString() } }
function row(local_type: bigint | number, sender_username: string, message_content: string, create_time = start) {
  return { local_type, sender_username, computed_is_send: sender_username === 'owner' ? 1 : 0, message_content, create_time }
}
function prepared(options: { stale?: boolean; abort?: AbortController; partial?: boolean } = {}) {
  let revision = 0, closed = 0
  const rows: Record<string, any[]> = { alpha: [row(1, 'owner', 'A🙂\n'), row(3, 'peer', ''), row(34, 'peer', ''), row(43, 'peer', ''), row(47, 'peer', ''), row(50, '', '')],
    beta: [row(49, 'peer', '<type>6</type>'), row(49, 'peer', '<type>2000</type>'), row((2001n << 32n) + 49n, 'owner', '', end - 1)] }
  return { timezone: 'UTC', get closed() { return closed }, getStatus: async () => ({}),
    ensureConnected: async () => ({ accountScope: 'scope', accountId: 'owner', dataDir: '', mode: 'snapshot' as const }),
    async getFreshness() { return { mode: 'snapshot', connection_id: 'fixture', revision_end: revision } as Freshness },
    warnings: () => options.partial ? [{ code: 'PARTIAL_SOURCES' }] : [],
    async call(method: string, args: any) {
      if (method === 'closeMessageCursor') { closed++; return {} }
      if (method === 'openMessageCursor') {
        assert.equal(args.beginTimestamp, start)
        assert.equal(args.endTimestamp, end - 1)
        return { cursor: args.sessionId }
      }
      if (method !== 'fetchMessageBatch') throw Error(method)
      if (options.stale) revision++
      options.abort?.abort()
      return { success: true, rows: rows[args.cursor], hasMore: false }
    },
  }
}
test('statistics preserve calendar boundaries, raw message types, special counters, senders, UTF-32 lengths and per-chat/combined totals', async () => {
  const runtime = prepared()
  const result = await chatStatistics(runtime, scope)
  const total = result.totals
  assert.equal(total.total_messages, 9)
  assert.equal(total.sent_messages, 2)
  assert.equal(total.received_messages, 6)
  assert.equal(total.unknown_sender, 1)
  assert.equal(total.sender_counts[personId('scope', 'peer')], 6)
  assert.equal(total.distinct_senders, 2)
  assert.equal(total.text_characters, 3)
  for (const count of [total.call_messages, total.voice_messages, total.image_messages, total.video_messages, total.emoji_messages, total.file_messages, total.transfer_messages, total.red_packet_messages]) assert.equal(count, 1)
  assert.equal(total.type_counts[String((2001n << 32n) + 49n)], 1)
  assert.deepEqual(total.available_years_in_range, [2025, 2024])
  assert.deepEqual({ ...total.date_counts }, { '2024-12-31': 8, '2025-01-01': 1 })
  assert.deepEqual({ ...total.weekday_counts }, { Tue: 8, Wed: 1 })
  assert.equal(total.first_timestamp, start)
  assert.equal(total.last_timestamp, end - 1)
  assert.equal(result.chats[chats[0]].total_messages, 6)
  assert.equal(result.chats[chats[1]].total_messages, 3)
  assert.equal(runtime.closed, 2)
  assert.equal(result.scan_complete, true)
  assert.equal((await chatStatistics(prepared({ partial: true }), scope)).scan_complete, false)
})
test('statistics fail cleanly on row budgets, cancellation, duplicate selection, invalid timezone and revision changes', async () => {
  const limited = prepared()
  await assert.rejects(chatStatistics(limited, { ...scope, max_messages: 1 }), { code: 'STATISTICS_LIMIT' })
  assert.equal(limited.closed, 1)
  const aborted = new AbortController(), interrupted = prepared({ abort: aborted })
  await assert.rejects(chatStatistics(interrupted, scope, aborted.signal), { code: 'CANCELLED' })
  assert.equal(interrupted.closed, 1)
  await assert.rejects(chatStatistics(prepared({ stale: true }), scope), { code: 'CURSOR_STALE' })
  await assert.rejects(chatStatistics(prepared(), { ...scope, chat_ids: [chats[0], chats[0]] }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(chatStatistics(prepared(), { ...scope, timezone: 'bad/timezone' }), { code: 'INVALID_TIMEZONE' })
})
