import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { AgentCliInstallation } from '@antumi/protocol'
import { launchFile } from '@antumi/protocol/node'
import { findOnPath, parseVersion } from '../../environment-check'
import type { AgentDetection } from '../agent-adapter'

const execute = promisify(execFile)

// PenguinHarness writes its own penguin.cmd shim at every server start: it sets PENGUIN_HOME and
// ELECTRON_RUN_AS_NODE and runs its Electron binary as Node against its CLI script. Antumi's
// Windows shim resolver knows npm, pnpm and Volta shims but not this shape, so read the two paths
// out of it instead of going through cmd.exe.
async function penguinShim(path: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> {
  if (!/\.(cmd|bat)$/i.test(path) || process.platform !== 'win32') return launchFile(path, [...args], env)
  try {
    return launchFile(path, [...args], env)
  } catch {
    // Not a shim Antumi recognises: try PenguinHarness' own.
  }
  const content = await readFile(path, 'utf8').catch(() => '')
  const exe = /"([^"]+\.exe)"/i.exec(content)?.[1]
  const script = /\.exe"?\s+"([^"]+\.js)"/i.exec(content)?.[1]
  if (!exe || !script) throw new Error('无法识别 penguin 命令垫片，请在终端运行 penguin --version 确认 PenguinHarness 安装')
  const nextEnv: NodeJS.ProcessEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' }
  const home = /set\s+"PENGUIN_HOME=([^"]*)"/i.exec(content)?.[1]
  if (home && !env.PENGUIN_HOME) nextEnv.PENGUIN_HOME = home
  return { file: exe, args: [script, ...args], env: nextEnv }
}

export async function penguinCommand(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<{ file: string; args: string[]; env: NodeJS.ProcessEnv } | null> {
  const path = await findOnPath('penguin', env.PATH ?? '', process.platform)
  if (!path) return null
  return penguinShim(path, args, env)
}

async function penguinVersion(path: string): Promise<string | null> {
  const launch = await penguinShim(path, ['--version'], process.env).catch(() => null)
  if (!launch) return null
  const result = await execute(launch.file, launch.args, { env: launch.env, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true }).catch(() => null)
  return result ? parseVersion(`${result.stdout}\n${result.stderr}`) : null
}

// The CLI is found on PATH; whether an Agent's API is on and a key exists is reported by the
// bridge when a stage starts, with a message the user can act on.
export async function detectPenguin(pathEnv: string, platform: NodeJS.Platform): Promise<AgentDetection> {
  const path = await findOnPath('penguin', pathEnv, platform)
  if (!path) return { status: 'missing', version: null, path: null, signedIn: null }
  const version = await penguinVersion(path)
  return { status: version ? 'ok' : 'unknown', version, path, signedIn: null, ...(version ? {} : { problem: 'probe-failed' as const }) }
}

export function penguinInstallation(): AgentCliInstallation | null {
  return null
}
