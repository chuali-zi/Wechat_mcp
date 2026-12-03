import assert from 'node:assert/strict'
import test from 'node:test'
import { matchAttachmentText } from '../mcp/attachment-search'

test('attachment contents use a case-sensitive literal and count non-overlapping occurrences', () => {
  assert.deepEqual(matchAttachmentText('aAa aa+', 'AA'), { status: 'no_match', match_count: 0, first_excerpt: null })
  assert.equal(matchAttachmentText('aaaaa', 'aa').match_count, 2)
  assert.equal(matchAttachmentText('[[.*]] .*.?', '.*').match_count, 2)
  assert.throws(() => matchAttachmentText('text', ''), { code: 'INVALID_ARGUMENT' })
})

test('a bounded excerpt preserves Unicode characters on both edges', () => {
  const surroundings = '😃' + '前'.repeat(63) + 'needle' + '后'.repeat(63) + '😃'
  const text = '省略' + surroundings + '省略'
  assert.equal(matchAttachmentText(text, 'needle').first_excerpt, surroundings)
})
