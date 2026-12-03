import assert from 'node:assert/strict'
import test from 'node:test'
import { accountScope, decodeMessageId, messageId } from '../shared/chat/ids'
import { normalizeMessage } from '../shared/chat/normalize'

const owner = 'wxid_synthetic_owner'
const scope = accountScope(owner)
const context = { accountId: owner, accountScope: scope, sessionId: 'wxid_synthetic_chat' }

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server_id: '900719925474099312345',
    local_id: '7',
    create_time: 1_700_000_000,
    local_type: 1,
    is_send: 0,
    sender_username: 'wxid_synthetic_sender',
    message_content: 'hello',
    _relative_db: 'message/message_0.db',
    table_name: 'MSG_123',
    ...overrides
  }
}

test('message IDs preserve an unsafe server ID across restart-like decoding', () => {
  const id = messageId(scope, context.sessionId, row())
  const restartedScope = accountScope(` ${owner} `)
  const decoded = decodeMessageId(id, restartedScope)
  assert.equal(decoded.sessionId, context.sessionId)
  assert.equal(decoded.locator.serverId, '900719925474099312345')
  assert.equal(decoded.locator.relativeDb, undefined)
  assert.throws(() => decodeMessageId(id, accountScope('another-owner')))
})

test('server-ID message identity ignores live/snapshot source metadata', () => {
  const serverOnly = { server_id: '900719925474099312345' }
  const liveRow = { ...serverOnly, _relative_db: 'message/message_0.db', _table_name: 'MSG_0', local_id: '7', create_time: 1_700_000_000 }
  const snapshotRow = { ...serverOnly, _relative_db: 'snapshot/messages/message_99.db', _table_name: 'MSG_99', local_id: '800', create_time: 1_700_100_000 }
  assert.equal(messageId(scope, context.sessionId, liveRow), messageId(scope, context.sessionId, snapshotRow))
})

test('local-only message locator round-trips exact source and IDs without a fabricated fallback', () => {
  const sourceRow = {
    local_id: '900719925474099312347',
    create_time: 1_700_000_123,
    _relative_db: 'message/message_17.db',
    _table_name: 'MSG_1700000000'
  }
  const decoded = decodeMessageId(messageId(scope, context.sessionId, sourceRow), scope)
  assert.equal(decoded.locator.serverId, undefined)
  assert.equal(decoded.locator.relativeDb, 'message/message_17.db')
  assert.equal(decoded.locator.table, 'MSG_1700000000')
  assert.equal(decoded.locator.localId, '900719925474099312347')
  assert.equal(decoded.locator.createTime, 1_700_000_123)

  assert.throws(() => normalizeMessage(row({
    server_id: undefined,
    _relative_db: undefined,
    _table_name: undefined,
    local_id: undefined
  }), context), /reliable locator/)
})

test('normalization keeps text, quote snapshots, and file metadata', () => {
  const text = normalizeMessage(row({ message_content: 'Keep the original wording.' }), context)
  assert.equal(text.type, 'text')
  assert.equal(text.text, 'Keep the original wording.')
  assert.equal(text.text_complete, true)

  const quote = normalizeMessage(row({
    local_type: 49,
    message_content: '<appmsg><title><![CDATA[My reply]]></title><type>57</type><refermsg><chatusr><![CDATA[wxid_quoted]]></chatusr><content><![CDATA[Original &amp; exact words]]></content><svrid>900719925474099398765</svrid></refermsg></appmsg>'
  }), context)
  assert.equal(quote.type, 'quote')
  assert.equal(quote.quote?.state, 'unresolved')
  assert.equal(quote.quote?.text, 'Original &amp; exact words')
  assert.equal(quote.quote?.sender_id, normalizeMessage(row({ sender_username: 'wxid_quoted' }), context).sender_id)
  const target = decodeMessageId(quote.quote!.target_id!, scope)
  assert.equal(target.locator.serverId, '900719925474099398765')
  const referencedMessageId = messageId(scope, context.sessionId, row({ server_id: '900719925474099398765', _relative_db: 'message/other.db', local_id: '999', create_time: 1_700_100_000 }))
  assert.equal(quote.quote?.target_id, referencedMessageId)

  const file = normalizeMessage(row({
    local_type: '18446744073709551665', // 2^64 + local app-message type 49
    message_content: '<appmsg><title><![CDATA[budget.xlsx]]></title><type>6</type><appattach><fileext>xlsx</fileext></appattach></appmsg>'
  }), context)
  assert.equal(file.type, 'file')
  assert.equal(file.attachment?.title, 'budget.xlsx')
})

test('@ text without parsed metadata remains unknown; parsed IDs become stable people', () => {
  const unknown = normalizeMessage(row({ message_content: 'Alice @Alice please review' }), context)
  assert.equal(unknown.mentions.state, 'unknown')
  assert.deepEqual(unknown.mentions.person_ids, [])

  const known = normalizeMessage(row({ message_content: '<msg><atuserlist>wxid_alice,notify@all</atuserlist>@Alice</msg>' }), context)
  assert.equal(known.mentions.state, 'known')
  assert.equal(known.mentions.everyone, true)
  assert.equal(known.mentions.person_ids.length, 1)

  const sourceOnly = normalizeMessage(row({ message_content: 'Hello', source: '<msgsource><![CDATA[<atuserlist>wxid_bob</atuserlist>]]></msgsource>' }), context)
  assert.equal(sourceOnly.mentions.state, 'known')
  assert.deepEqual(sourceOnly.mentions.person_ids, [normalizeMessage(row({ sender_username: 'wxid_bob' }), context).sender_id])
})

test('merged records keep child text and mark missing children partial; unknown XML is retained', () => {
  const forwarded = normalizeMessage(row({
    local_type: 49,
    message_content: '<appmsg><title><![CDATA[Chat history]]></title><type>19</type><recorditem><![CDATA[<recordinfo><datalist><dataitem><sourcename>Alice</sourcename><datadesc>First child text</datadesc></dataitem><dataitem><datadesc>Second &#x1F642;</datadesc></dataitem></datalist></recordinfo>]]></recorditem></appmsg>'
  }), context)
  assert.equal(forwarded.type, 'forwarded')
  assert.equal(forwarded.content_status, 'parsed')
  assert.match(forwarded.text, /Alice: First child text/)
  assert.match(forwarded.text, /Second 🙂/)

  const incomplete = normalizeMessage(row({ local_type: 49, message_content: '<appmsg><title>Chat history</title><type>19</type></appmsg>' }), context)
  assert.equal(incomplete.content_status, 'partial')
  assert.equal(incomplete.text, 'Chat history')

  const unknown = normalizeMessage(row({ local_type: 999, message_content: '<odd><payload><![CDATA[original payload]]></payload></odd>' }), context)
  assert.equal(unknown.type, 'other')
  assert.equal(unknown.content_status, 'partial')
  assert.match(unknown.text, /original payload/)
})
