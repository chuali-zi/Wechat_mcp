import { parentPort, workerData } from 'node:worker_threads'
import sharp from 'sharp'

type Frame = { width: number; height: number; decode(): Promise<{ data: Uint8ClampedArray }> }
const decode = require('heic-decode') as { all(input: { buffer: Buffer }): Promise<Frame[] & { dispose(): void }> }

async function convert() {
  let frames: Awaited<ReturnType<typeof decode.all>> | undefined
  try {
    frames = await decode.all({ buffer: Buffer.from(workerData) })
    const frame = frames[0]
    if (!frame || frame.width <= 0 || frame.height <= 0) throw new Error()
    if (frame.width * frame.height > 32_000_000) throw new Error('IMAGE_PIXEL_LIMIT')
    const { data: rgba } = await frame.decode()
    const jpeg = await sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
      raw: { width: frame.width, height: frame.height, channels: 4 }
    }).jpeg({ quality: 95 }).toBuffer()
    parentPort?.postMessage({ data: jpeg })
  } catch (error) {
    parentPort?.postMessage({ error: (error as Error).message === 'IMAGE_PIXEL_LIMIT' ? 'IMAGE_PIXEL_LIMIT' : 'HEIC_CONVERSION_FAILED' })
  } finally { frames?.dispose() }
}

void convert()
