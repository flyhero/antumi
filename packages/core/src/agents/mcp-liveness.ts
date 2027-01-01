import { randomBytes } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { access, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { writePrivateJson } from '@antumi/protocol/node'

// The agent owns the server's stdio. A challenge in the stage's private directory lets
// core check the same event loop without sending anything down that stream or running a tool.
const token = () => randomBytes(12).toString('hex')
const challenge = /^[a-f0-9]{24}\.ping$/

export function watchMcpProbes(file: string) {
  const id = token()
  const prefix = path.basename(file) + '.' + id + '.'
  const dir = path.dirname(file)
  let watcher: FSWatcher | undefined
  let listed = false
  const ready = () => {
    listed = true
    return writePrivateJson(file, { ready: true, pid: process.pid, ...(watcher ? { probe: id } : {}) })
  }
  try {
    watcher = watch(dir, { persistent: false }, (_event, name) => {
      if (!name?.startsWith(prefix) || !challenge.test(name.slice(prefix.length))) return
      const ping = path.join(dir, name)
      // Duplicate notifications and probes withdrawn by core are harmless.
      void rename(ping, ping + '.pong').catch(() => {})
    })
    watcher.on('error', () => {
      watcher?.close()
      watcher = undefined
      if (listed) void ready().catch(() => {})
    })
  } catch {
    // Some file systems cannot watch directories. Keep the PID check there.
  }
  return { ready, close: () => watcher?.close() }
}

type McpProbeResult = 'responsive' | 'timeout' | 'unknown'

// Only the server that published this stage's marker knows which challenges to answer.
// A fresh name for every attempt keeps concurrent sends and late replies separate.
export async function probeMcp(file: string, id: string, signal?: AbortSignal, waitMs = 2_000): Promise<McpProbeResult> {
  if (signal?.aborted) return 'unknown'
  const ping = file + '.' + id + '.' + token() + '.ping'
  const pong = ping + '.pong'
  let watcher: FSWatcher | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    const listener = watch(path.dirname(file), { persistent: false })
    watcher = listener
    const observed = new Promise<'changed' | 'unknown'>((resolve) => {
      abort = () => resolve('unknown')
      signal?.addEventListener('abort', abort, { once: true })
      listener.on('error', abort)
      listener.on('change', (_event, name) => {
        if (name === path.basename(pong)) resolve('changed')
      })
    })
    await writePrivateJson(ping, {})
    const start = Date.now()
    const deadline = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs) })
    const event = await Promise.race([observed, deadline])
    if (event === 'unknown' || signal?.aborted) return 'unknown'
    // Watch notifications can coalesce. Check the actual response even on timeout.
    try {
      await access(pong)
      return 'responsive'
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return 'unknown'
    }
    if (event !== 'timeout' || Date.now() - start > waitMs + 1_000) return 'unknown'
    await access(ping)
    return 'timeout'
  } catch {
    return 'unknown'
  } finally {
    watcher?.close()
    if (timer) clearTimeout(timer)
    if (abort) signal?.removeEventListener('abort', abort)
    await rm(ping, { force: true }).catch(() => {})
    await rm(pong, { force: true }).catch(() => {})
  }
}
