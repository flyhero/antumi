// Source-run core entry (pnpm dev / start): runs on this computer as the desktop's local backend,
// so it carries the same local launch marker the packaged desktop app passes to its core.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const [mode, ...rest] = process.argv.slice(2)
const args = [tsx, ...(mode === 'watch' ? ['watch'] : []), ...(rest.length > 0 ? rest : ['src/main.ts'])]
const child = spawn(process.execPath, args, {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ANTUMI_DESKTOP_LOCAL: '1' }
})
const forward = (signal) => child.kill(signal)
process.on('SIGINT', forward)
process.on('SIGTERM', forward)
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exitCode = code ?? 1
})
