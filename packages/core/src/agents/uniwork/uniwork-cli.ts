import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ChatCatalog } from '@antumi/protocol'
import { launchFile } from '@antumi/protocol/node'
import { probeChatCatalog } from '../../chat-catalog'
import { findOnPath, parseVersion } from '../../environment-check'
import { Rejection } from '../../rejection'
import type { AgentDetection } from '../agent-adapter'
import { AcpDriver } from '../acp/acp-driver'
import { hermesCompatible } from '../hermes/hermes-cli'
import { uniworkDialect } from './uniwork-dialect'

const execute = promisify(execFile)

// UniWork（联通元景数字员工）把它自带的 Hermes 运行时放在安装目录的
// resources\agent-payload\bin\hermes.exe（旁边还有 hermes-acp.exe、hermes-agent.exe）。
// 它写进 %APPDATA%\uniwork\bin 的 hermes.cmd 是桌面技能 CLI（一个起 Electron 应用的
// PowerShell 脚本），不是这份运行时，所以不运行它。同一目录的 skills-cli.ps1 记着 UniWork 的
// 安装位置（$cliElectron）。
export function uniworkRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const appData = env.APPDATA
  if (!appData) return null
  const script = path.join(appData, 'uniwork', 'bin', 'skills-cli.ps1')
  let exe: string | undefined
  try {
    exe = /\$cliElectron\s*=\s*'([^']+)'/.exec(readFileSync(script, 'utf8'))?.[1]
  } catch {
    return null
  }
  return exe ? path.dirname(exe) : null
}

// The Hermes runtime UniWork installed, or null. Windows only: UniWork is a Windows desktop app.
export function uniworkExe(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'win32') return null
  const root = uniworkRoot(env)
  if (!root) return null
  const exe = path.win32.join(root, 'resources', 'agent-payload', 'bin', 'hermes.exe')
  return existsSync(exe) ? exe : null
}

async function uniworkVersion(exe: string): Promise<string | null> {
  const launch = launchFile(exe, ['--version'], process.env)
  const result = await execute(launch.file, launch.args, { env: launch.env, timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true }).catch(() => null)
  return parseVersion(result?.stdout ?? '')
}

// UniWork's own `hermes` on PATH (%APPDATA%\uniwork\bin\hermes) is what marks it installed; its
// `skills-cli.ps1` beside it gives the install folder where its Hermes runtime sits.
export async function detectUniwork(pathEnv: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): Promise<AgentDetection> {
  const missing: AgentDetection = { status: 'missing', version: null, path: null, signedIn: null }
  if (platform !== 'win32') return missing
  const hermes = await findOnPath('hermes', pathEnv, platform)
  if (!hermes || !/(^|[\\/])uniwork[\\/]/i.test(hermes)) return missing
  const exe = uniworkExe(env, platform)
  if (!exe) return missing
  const version = await uniworkVersion(exe)
  const compatible = hermesCompatible(version)
  return {
    status: compatible ? 'ok' : 'unknown', version, path: exe, signedIn: null,
    ...(!compatible ? { problem: version === null ? 'probe-failed' as const : 'incompatible-version' as const } : {})
  }
}

export async function requireUniwork(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const exe = uniworkExe(env)
  if (!exe) throw new Rejection('uniwork-runtime-missing', '未找到 UniWork（联通元景数字员工）自带的 Hermes 运行时，请确认 UniWork 已安装并能正常打开')
  const version = await uniworkVersion(exe)
  if (!hermesCompatible(version)) throw new Rejection('uniwork-runtime-unsupported', 'UniWork 自带的 Hermes 运行时版本过旧，请升级 UniWork（需要 0.23 以上的 Hermes 运行时）')
  return exe
}

// The runtime lists its models and modes as Hermes does: one probe session, nothing sent to the model.
export async function uniworkCatalog(cwd: string): Promise<ChatCatalog | null> {
  const command = await requireUniwork()
  return probeChatCatalog(new AcpDriver(uniworkDialect, 'catalog', { cwd, extraDirs: [], resume: null }), { command, args: ['acp'] }, cwd, undefined, 'uniwork')
}
