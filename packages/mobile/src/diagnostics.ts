import type { File } from 'expo-file-system'

// A small, bounded log for looking at a phone build after the fact. It is kept in the app's
// documents folder, written in the background and never includes credentials or request bodies.
const MAX_LINES = 2_000
const KEEP_PREVIOUS = 400
const FLUSH_DELAY_MS = 500
const HEARTBEAT_MS = 500
const enabled = typeof process === 'undefined' || process.env?.NODE_ENV !== 'test'

let lines: string[] = []
let started = false
let timer: ReturnType<typeof setTimeout> | null = null
let flushing = false
let file: File | null = null

async function logFile(): Promise<File> {
  if (!file) {
    const { File, Paths } = await import('expo-file-system')
    file = new File(Paths.document, 'antumi-diagnostics.log')
  }
  return file
}

function line(scope: string, message: string, data?: Record<string, unknown>): string {
  let detail = ''
  if (data) {
    try { detail = ` ${JSON.stringify(data)}` } catch {}
  }
  return `${new Date().toISOString()} [${scope}] ${message}${detail}`
}

function scheduleFlush(): void {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void flushDiagnostics()
  }, FLUSH_DELAY_MS)
}

export async function startDiagnostics(): Promise<void> {
  if (!enabled || started) return
  started = true
  let lastBeat = Date.now()
  setInterval(() => {
    const now = Date.now()
    const late = now - lastBeat - HEARTBEAT_MS
    lastBeat = now
    // A long gap is usually the app being suspended, not a blocked JS thread.
    if (late > 250 && late < 10_000) logEvent('js', 'stall', { ms: late })
  }, HEARTBEAT_MS)
  try {
    const target = await logFile()
    if (target.exists) {
      const previous = (await target.text()).split('\n').filter(Boolean).slice(-KEEP_PREVIOUS)
      lines = [...previous, ...lines].slice(-MAX_LINES)
    }
  } catch {}
  const Application = await import('expo-application')
  logEvent('app', 'diagnostics started', {
    version: Application.nativeApplicationVersion,
    build: Application.nativeBuildVersion
  })
}

export function logEvent(scope: string, message: string, data?: Record<string, unknown>): void {
  if (!enabled) return
  const entry = line(scope, message, data)
  lines.push(entry)
  if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES)
  console.info(`[antumi] ${entry}`)
  scheduleFlush()
}

export async function flushDiagnostics(): Promise<void> {
  if (!started || flushing || lines.length === 0) return
  flushing = true
  const body = `${lines.join('\n')}\n`
  try {
    const target = await logFile()
    await target.write(body)
  } catch {
    // Logging must never keep the app from working.
  } finally {
    flushing = false
  }
}

export async function readDiagnostics(): Promise<string> {
  await flushDiagnostics()
  try {
    return await (await logFile()).text()
  } catch {
    return lines.join('\n')
  }
}

