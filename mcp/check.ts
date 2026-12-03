import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { tmpdir } from 'node:os'

/** Self-test the shipped stdio command. Only counts and error codes leave this client. */
export async function checkServer(config: { command: string; args: string[] }) {
  const client = new Client({ name: 'wechat-mcp-check', version: '2.0.0' })
  const transport = new StdioClientTransport({ ...config, cwd: tmpdir(), stderr: 'pipe' })
  transport.stderr?.on('data', () => {})
  const checks = { transport_connected: false, tools_listed: false, data_readable: false }
  try {
    const options = { timeout: 15000 }
    await client.connect(transport, options)
    checks.transport_connected = true
    const { tools } = await client.listTools({}, options)
    checks.tools_listed = ['get_status','qq_get_status','inspect_schema','write_copy_preview'].every(name => tools.some(tool => tool.name === name))
    const call = async (name: string, args = {}) => (await client.callTool({ name, arguments: args }, undefined, options)).structuredContent as any
    const inventory = await call('list_sources')
    const sources = inventory?.data?.sources || []
    const programs = new Set(sources.map((source: any) => source.platform))
    const results: boolean[] = []
    if (programs.has('wechat')) results.push((await call('find_chats', { limit: 1 }))?.success === true)
    if (programs.has('qq')) results.push((await call('qq_get_status'))?.success === true)
    checks.data_readable = results.length > 0 && results.every(Boolean) && sources.every((s: any) => s.status === 'recognized')
    return { success: Object.values(checks).every(Boolean), checks, source_count: sources.length }
  } catch { return { success: false, checks, error: { code: 'MCP_CONNECTION_FAILED' } } }
  finally { await client.close().catch(() => {}); await transport.close().catch(() => {}) }
}
