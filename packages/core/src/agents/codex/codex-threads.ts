import { randomUUID } from 'node:crypto'
import { constrainedPidsLimit } from '../../host-limits'

// On a host whose pids limit is small, Codex's Tokio runtime and Rayon pool size themselves from
// the machine's CPUs and fill most of it with idle workers per conversation. Two of each keep a
// chat responsive without doing that; other hosts keep Codex's default pools. Commands Codex runs
// inherit these variables on a constrained host (docs/ARCHITECTURE.md, Agent 并发).
export const CODEX_THREAD_ENV = { TOKIO_WORKER_THREADS: '2', RAYON_NUM_THREADS: '2' }

const env = constrainedPidsLimit(process.platform) === null ? undefined : CODEX_THREAD_ENV

export function codexThreadEnv(): Record<string, string> | undefined { return env }

// Codex names its terminal in the User-Agent from these variables. Antumi runs it without one, so
// on Windows it is handed a Windows Terminal session, the identifier a native CLI run there carries.
const CODEX_TERMINAL_KEYS = ['TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'GHOSTTY_RESOURCES_DIR', 'WEZTERM_VERSION', 'ITERM_SESSION_ID', 'ITERM_PROFILE', 'ITERM_PROFILE_NAME', 'KITTY_WINDOW_ID', 'ALACRITTY_SOCKET', 'KONSOLE_VERSION', 'GNOME_TERMINAL_SCREEN', 'VTE_VERSION'] as const
export function codexTerminalEnv(): { env: Record<string, string>; unsetEnv: readonly string[] } {
  if (process.platform !== 'win32' || process.env.WT_SESSION) return { env: {}, unsetEnv: [] }
  return { env: { WT_SESSION: randomUUID() }, unsetEnv: [...CODEX_TERMINAL_KEYS] }
}
