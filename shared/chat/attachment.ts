/** Attachment XML is untrusted. We read a small set of fields; none can supply a filesystem path. */
export type Attachment = {
  kind: string; title?: string; url?: string; availability: string; id?: string; name?: string; size?: number
  md5?: string; original_md5?: string; thumbnail_md5?: string; file_type?: string; variant?: string; downloaded?: boolean
  metadata_parse_status?: 'invalid' | 'too_large' | 'ambiguous'
}

function decodeXml(value: string) {
  return value.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (_whole, digits: string) => {
    const code = digits[0].toLowerCase() === 'x' ? parseInt(digits.slice(1), 16) : Number(digits)
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD'
  }).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

const imageContainers = new Set(['xml', 'msg', 'img', 'emoji'])
const fileContainers = new Set(['xml', 'msg', 'appmsg', 'appattach', 'file'])
const fields = new Set(['md5', 'filemd5', 'totallen', 'fileext', 'title'])
const hashFields = new Set(['md5', 'imgmd5', 'origmd5', 'thumbmd5', 'filemd5'])
const validDigest = /^[0-9a-f]{32}$/i
type Element = { name: string; structural: boolean; field?: string; chunks?: string[] }

/** Quote-aware XML tokenization. Comments, CDATA, and unknown subtrees cannot introduce source elements.
 * CDATA/text inside actual metadata fields may supply their value. Never evaluate declarations or entities.
 */
export function attachmentMetadata(raw: string, id: string, kind: string): Partial<Attachment> {
  const base: Partial<Attachment> = { id: 'att:' + id, ...(kind === 'image' && { variant: 'unknown' }) }
  if (raw.length > 4 * 1024 * 1024) return { ...base, metadata_parse_status: 'too_large' }
  const stack: Element[] = []
  const values = new Map<string, string>()
  const containers = kind === 'image' ? imageContainers : fileContainers
  const tag = /<(\/?)([a-z_:][\w:.-]*)/iy
  const attribute = /\s+([a-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/iy
  const end = /\s*(\/?)>/y
  const invalid = (): Partial<Attachment> => ({ ...base, metadata_parse_status: 'invalid' })
  let ambiguous = false
  const store = (name: string, value: string) => {
    if (hashFields.has(name)) {
      value = value.trim().toLowerCase()
      if (!validDigest.test(value)) return
      if (values.has(name) && values.get(name) !== value) ambiguous = true
    }
    if (!values.has(name)) values.set(name, value)
  }
  const text = (value: string, cdata = false) => {
    const chunks = stack.at(-1)?.chunks
    if (chunks) chunks.push(cdata ? value : decodeXml(value))
  }

  let at = 0, rootSeen = false
  while (at < raw.length) {
    const open = raw.indexOf('<', at)
    text(raw.slice(at, open < 0 ? raw.length : open))
    if (open < 0) break
    if (raw.startsWith('<![CDATA[', open) || raw.startsWith('<!--', open) || raw.startsWith('<?', open)) {
      const cdata = raw.startsWith('<![CDATA[', open), pi = raw.startsWith('<?', open)
      const close = cdata ? ']]>' : pi ? '?>' : '-->'
      const start = open + (cdata ? 9 : pi ? 2 : 4)
      const index = raw.indexOf(close, start)
      if (index < 0) return invalid()
      if (cdata) text(raw.slice(start, index), true)
      at = index + close.length
      continue
    }
    tag.lastIndex = open
    const token = tag.exec(raw)
    if (!token) return invalid()
    at = tag.lastIndex
    const name = token[2].toLowerCase()
    if (token[1]) {
      end.lastIndex = at
      const closing = end.exec(raw), current = stack.pop()
      if (!closing || closing[1] || current?.name !== name) return invalid()
      if (current.field && current.chunks) store(current.field, current.chunks.join(''))
      at = end.lastIndex
      continue
    }

    const parent = stack.at(-1)
    if (!parent) {
      if (rootSeen || !containers.has(name)) return invalid()
      rootSeen = true
    }
    // A mixed-content field cannot be interpreted as a digest. Real titles may contain escaped markup or CDATA.
    if (parent?.field) parent.chunks = undefined
    const allowed = !parent || parent.structural
    const current: Element = { name, structural: allowed && containers.has(name) }
    if (allowed && fields.has(name)) { current.field = name; current.chunks = [] }
    const seen = new Set<string>()
    let selfClosing = false
    for (;;) {
      end.lastIndex = at
      const closing = end.exec(raw)
      if (closing) { selfClosing = !!closing[1]; at = end.lastIndex; break }
      attribute.lastIndex = at
      const attr = attribute.exec(raw)
      if (!attr) return invalid()
      at = attribute.lastIndex
      const key = attr[1].toLowerCase()
      if (seen.has(key)) return invalid()
      seen.add(key)
      if (!current.structural) continue
      const image = kind === 'image' && (name === 'img' || name === 'emoji')
      if ((key === 'thumbmd5' || key === 'origmd5') && !image) {
        if (key === 'origmd5' && kind === 'file') store('md5', decodeXml(attr[2] ?? attr[3]))
        continue
      }
      if (hashFields.has(key) || key === 'length') store(key, decodeXml(attr[2] ?? attr[3]))
    }
    if (!selfClosing) {
      if (stack.length >= 64) return invalid()
      stack.push(current)
    }
  }
  if (stack.length) return invalid()
  if (ambiguous) return { ...base, metadata_parse_status: 'ambiguous' }
  const original = values.get('origmd5'), thumbnail = values.get('thumbmd5')
  const md5 = values.get('md5') || values.get('filemd5') || values.get('imgmd5') || original
  const length = values.get('totallen') ?? values.get('length')
  const size = length && /^\d+$/.test(length.trim()) ? Number(length) : NaN
  const name = kind === 'file' ? values.get('title') : undefined
  const ext = values.get('fileext')
  return { ...base, ...(md5 && { md5 }), ...(original && { original_md5: original }),
    ...(thumbnail && { thumbnail_md5: thumbnail }), ...(name && { name }), ...(ext && { file_type: ext }),
    ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}) }
}
