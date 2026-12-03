import { readMedia } from './media'
import type { McpRuntime } from './runtime'

/** Count non-overlapping literal occurrences. Context boundaries preserve surrogate pairs. */
export function matchAttachmentText(text: string, query: string) {
  if (!query) throw Object.assign(new Error('搜索词不能为空。'), { code: 'INVALID_ARGUMENT' })
  const first = text.indexOf(query)
  if (first < 0) return { status: 'no_match', match_count: 0, first_excerpt: null }
  let count = 0
  for (let at = first; at !== -1; at = text.indexOf(query, at + query.length)) count++
  let start = Math.max(0, first - 64)
  let end = Math.min(text.length, first + query.length + 64)
  const lowSurrogate = (at: number) => text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff
  if (start > 0 && lowSurrogate(start)) start--
  if (end < text.length && lowSurrogate(end)) end++
  return { status: 'matched', match_count: count, first_excerpt: text.slice(start, end) }
}

export async function searchAttachmentText(runtime: McpRuntime, ids: string[], query: string, signal?: AbortSignal) {
  if (ids.some(id => !id.startsWith('att:') || id.length <= 4)) {
    throw Object.assign(new Error('请使用 list_attachments 返回的附件 ID。'), { code: 'INVALID_ARGUMENT' })
  }
  const results = []
  let searched = 0
  for (const attachmentId of new Set(ids)) {
    const messageId = attachmentId.slice(4)
    const { data } = await readMedia(runtime, messageId, { representation: 'text' }, signal)
    const name = typeof data.name === 'string' ? data.name : data.title
    const ref = { attachment_id: attachmentId, message_id: messageId,
      ...(typeof name === 'string' && { name: name.slice(0, 256), name_truncated: name.length > 256 }) }
    if (data.text_complete === true && typeof data.text === 'string') {
      results.push({ ...ref, ...matchAttachmentText(data.text, query) })
      searched++
    } else {
      results.push({ ...ref, status: 'unreadable', match_count: null, first_excerpt: null,
        availability: data.availability, reason: data.reason || 'text_unavailable' })
    }
  }
  return { query, results, searched_count: searched, unreadable_count: results.length - searched }
}
