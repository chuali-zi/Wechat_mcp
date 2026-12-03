// chat_room.ext_buffer stores repeated length-delimited member records.
// Preserve "not set" only when a complete member record actually exists.
function* fields(bytes: Uint8Array): Generator<[number, number, Uint8Array]> {
  let position = 0
  function varint(): bigint {
    let value = 0n
    for (let shift = 0n; shift < 70n && position < bytes.length; shift += 7n) {
      const byte = bytes[position++]
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value
    }
    throw new Error('invalid varint')
  }
  while (position < bytes.length) {
    const tag = Number(varint()), number = Math.floor(tag / 8), wire = tag % 8
    if (!Number.isSafeInteger(tag) || number < 1) throw new Error('invalid field')
    if (wire === 0) { varint(); yield [number, wire, new Uint8Array(0)]; continue }
    const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : -1
    if (size < 0 || size > bytes.length - position) throw new Error('invalid length')
    const value = bytes.subarray(position, position + size)
    position += size
    yield [number, wire, value]
  }
}
export function groupNicknames(blob: unknown): Map<string, string> {
  const names = new Map<string, string>()
  if (!(blob instanceof Uint8Array)) return names
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for (const [number, wire, record] of fields(blob)) {
      if (number !== 1 || wire !== 2) continue
      let user = '', nickname = ''
      for (const [field, kind, text] of fields(record)) {
        if (field !== 1 && field !== 2) continue
        if (kind !== 2) throw new Error('invalid member')
        if (field === 1) user = decoder.decode(text)
        else nickname = decoder.decode(text)
      }
      if (!user || names.has(user)) throw new Error('ambiguous member')
      names.set(user, nickname)
    }
  } catch { names.clear() }
  return names
}
