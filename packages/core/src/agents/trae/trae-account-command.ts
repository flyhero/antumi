import { lstat, readFile, stat } from 'node:fs/promises'
import path from 'node:path'

// The public Windows x64 build of 0.221.0 cannot open its age store.
// Use the installer's retained release for managed accounts until the launcher updates.
export async function traeAccountCommand(home?: string, signingIn = false): Promise<string> {
  if (!home) return 'traecli'
  // Usage refresh and removal can run before the next prepare() detaches an old junction.
  for (const name of ['secrets', 'secrets/traecli_auth.age']) {
    const entry = await lstat(path.join(home, 'cli', name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (entry?.isSymbolicLink()) throw new Error('TRAE 账号的凭据目录或文件指向另一个位置')
  }
  const local = process.env.LOCALAPPDATA
  if (process.platform !== 'win32' || process.arch !== 'x64' || !local) return 'traecli'
  const { findOnPath } = await import('../../environment-check')
  const command = await findOnPath('traecli', process.env.PATH ?? '', 'win32')
  const bin = path.join(local, 'Programs', 'TraeCLI', 'bin')
  if (!command || path.relative(path.join(bin, 'traecli.cmd'), command)) return 'traecli'
  const root = path.join(local, 'TraeCLI')
  try {
    const version = await readFile(path.join(root, 'current_version'), 'utf8')
    if (version.trim() !== '0.221.0') return 'traecli'
    const install = JSON.parse(await readFile(path.join(bin, 'trae-installation.json'), 'utf8'))
    if (install.channel !== 'public') return 'traecli'
  } catch { return 'traecli' }
  const release = path.join(root, 'releases', '0.219.0-x86_64-pc-windows-msvc', 'traex.exe')
  if (await stat(release).then((entry) => entry.isFile(), () => false)) return release
  if (signingIn) throw new Error('当前 TRAE CLI 0.221.0 无法加密保存个人登录，且未找到兼容的 0.219.0。请安装支持加密登录的官方版本后重试。')
  return 'traecli'
}
