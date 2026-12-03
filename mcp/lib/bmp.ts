export type Bitmap = { width: number; height: number; topDown: boolean; offset: number; stride: number; step: number }

export function inspectBitmap(head: Buffer, sourceSize: number, maxPixels: number): Bitmap {
  if (head.length < 18 || head.toString('latin1', 0, 2) !== 'BM') throw new Error('image_decode_failed')
  const dibSize = head.readUInt32LE(14)
  if (![40, 108, 124].includes(dibSize)) throw new Error('unsupported_image_format')
  if (head.length < 14 + dibSize) throw new Error('image_decode_failed')
  const width = head.readInt32LE(18), signedHeight = head.readInt32LE(22), height = Math.abs(signedHeight)
  if (width <= 0 || height === 0 || head.readUInt16LE(26) !== 1) throw new Error('image_decode_failed')
  if (width * height > maxPixels) throw new Error('image_exceeds_pixel_limit')
  const bits = head.readUInt16LE(28)
  if ((bits !== 24 && bits !== 32) || head.readUInt32LE(30) !== 0) throw new Error('unsupported_image_format')
  const step = bits / 8
  const stride = Math.ceil(width * step / 4) * 4
  const offset = head.readUInt32LE(10), declaredSize = head.readUInt32LE(2)
  const end = offset + stride * height
  if (offset < 14 + dibSize || end > sourceSize || (declaredSize && (declaredSize < end || declaredSize > sourceSize))) throw new Error('image_decode_failed')
  return { width, height, topDown: signedHeight < 0, offset, stride, step }
}

/** The uncompressed BI_RGB input stores padded rows of BGR/BGRX. Ignore the reserved fourth byte. */
export function bitmapRGB(bytes: Buffer, bitmap: Bitmap) {
  const { width, height, topDown, offset, stride, step } = bitmap
  const rgb = Buffer.allocUnsafe(width * height * 3)
  let to = 0
  for (let y = 0; y < height; y++) {
    let from = offset + (topDown ? y : height - 1 - y) * stride
    for (let x = 0; x < width; x++, from += step) {
      rgb[to++] = bytes[from + 2]
      rgb[to++] = bytes[from + 1]
      rgb[to++] = bytes[from]
    }
  }
  return rgb
}
