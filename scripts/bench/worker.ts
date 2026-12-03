// Private benchmark adapter. Both implementations receive the same line-delimited requests.
import { createInterface } from 'node:readline'
import { Catalog } from '../../mcp/prepared/catalog'
import { WechatReader } from '../../mcp/prepared/wechat'

async function main() {
  const catalog = new Catalog(process.argv[2])
  try {
    const reader = new WechatReader(catalog, 'synthetic-owner')
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, payload } = JSON.parse(line)
      const result = method === 'benchReady' ? { success: true } : await reader.call(method, payload)
      process.stdout.write(JSON.stringify({ id, result }) + '\n')
    }
  } finally {
    catalog.close()
  }
}
main().catch(() => { process.exitCode = 1 })
