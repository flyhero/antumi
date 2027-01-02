import { randomBytes } from 'node:crypto'
import { readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { constants, readFile, rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { writePrivateJson } from '@antumi/protocol/node'

// The agent owns the server's stdio. A challenge in the stage's private directory lets
// core check the same event loop without sending anything down that stream or running a tool.
// The server watches a file, never the directory: macOS reports directories through fseventsd,
// which falls seconds behind while agents are writing, and a healthy server would look stuck.
const token = () => randomBytes(12).toString('hex')
const channel = (file: string, id: string) => ({ ping: `${file}.${id}.ping`, pong: `${file}.${id}.pong` })

export function watchMcpProbes(file: string) {
  const id = token()
  const { ping, pong } = channel(file, id)
  let watcher: FSWatcher | undefined
  let recheck: ReturnType<typeof setTimeout> | undefined
  let copied = ''
  let listed = false
  // In one go, so an earlier copy never lands over a later one.
  const answer = () => {
    try {
      const asked = readFileSync(ping, 'utf8')
      if (asked === copied) return
      writeFileSync(pong, asked)
      copied = asked
    } catch { /* The stage's directory is gone. */ }
  }
  const ready = () => {
    listed = true
    return writePrivateJson(file, { ready: true, pid: process.pid, ...(watcher ? { probe: id } : {}) })
  }
  const close = () => {
    clearTimeout(recheck)
    watcher?.close()
    watcher = undefined
  }
  try {
    writeFileSync(ping, '', { mode: 0o600 })
    writeFileSync(pong, '', { mode: 0o600 })
    watcher = watch(ping, { persistent: false }, () => {
      answer()
      // On macOS a file's watch is set anew after each event, and misses what comes in between.
      clearTimeout(recheck)
      recheck = setTimeout(answer, 50).unref()
    })
    watcher.on('error', () => {
      close()
      if (listed) void ready().catch(() => {})
    })
  } catch {
    // Some file systems cannot be watched. Keep the PID check there.
  }
  return {
    ready,
    close: async () => {
      close()
      await Promise.all([ping, pong].map((each) => rm(each, { force: true }).catch(() => {})))
    }
  }
}

type McpProbeResult = 'responsive' | 'timeout' | 'unknown'

// Only the server that published this stage's marker answers on its files. Challenges are
// appended and answered together, which keeps concurrent sends and late replies separate.
export async function probeMcp(file: string, id: string, signal?: AbortSignal, waitMs = 2_000): Promise<McpProbeResult> {
  if (signal?.aborted) return 'unknown'
  const { ping, pong } = channel(file, id)
  const sent = token()
  const start = Date.now()
  try {
    // Never creates the file: without it there is no server to ask.
    await writeFile(ping, `${sent}\n`, { flag: constants.O_WRONLY | constants.O_APPEND })
    for (;;) {
      // Read after the time is up as well, so an answer core was late to look for still counts.
      const late = Date.now() - start
      if ((await readFile(pong, 'utf8')).includes(sent)) return 'responsive'
      // Core itself was held up or the computer slept: that says nothing about the server.
      if (late >= waitMs) return late > waitMs + 1_000 ? 'unknown' : 'timeout'
      await delay(10, undefined, { signal })
    }
  } catch {
    return 'unknown'
  }
}
