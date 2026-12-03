const { build } = require('esbuild')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
build({
  absWorkingDir: root,
  entryPoints: { server: 'mcp/server.ts', heicDecodeWorker: 'mcp/lib/heicDecodeWorker.ts' },
  outdir: 'build/mcp',
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['sharp', 'heic-decode'],
  legalComments: 'eof',
}).catch(() => { process.exitCode = 1 })
