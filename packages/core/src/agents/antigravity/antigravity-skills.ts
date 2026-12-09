import path from 'node:path'
import { readdir, realpath } from 'node:fs/promises'
import { skillCommandKey } from '../../agent-commands'
import type { ChatStage } from '../../chat-host'
import { skillsIn } from '../../skill-manifest'
import { gitTopLevel } from '../../workspace'
import { backendDataDir, effectiveGeminiHome } from './antigravity-backend'
import { antigravityProviderHome } from './antigravity-provider'

// agy reports skills and built-in commands alike. Only offer an inline reference when both the
// session advertises its name and we have its SKILL.md. Never promote arbitrary words to commands.
export async function antigravityInlineSkillFiles(stage: ChatStage, sessionsRoot: string): Promise<Map<string, string>> {
  // The managed 1.4.1 server reports only its own commands.
  if (stage.options.backend !== 'agy-cli' && !stage.route) return new Map()
  const home = stage.route ? antigravityProviderHome(sessionsRoot, stage.conversationId, stage.route) : effectiveGeminiHome(stage.accountHome)
  const dirs: string[] = []
  const projectRoots = [stage.options.cwd, ...stage.options.extraDirs]
  for (const project of projectRoots) {
    const cwd = await realpath(project).catch(() => null)
    if (!cwd) continue
    const top = await gitTopLevel(cwd) ?? cwd
    const ancestors: string[] = []
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      ancestors.push(dir)
      if (!path.relative(top, dir) || dir === path.dirname(dir)) break
    }
    // agy advertises the repository root's copy first when several projects define a name.
    for (const dir of ancestors.reverse()) {
      for (const root of ['.agent', '.agents', '_agent', '_agents']) dirs.push(path.join(dir, root, 'skills'))
    }
  }
  const config = path.join(home, 'config')
  const data = backendDataDir('agy-cli', home)
  dirs.push(path.join(config, 'skills'), path.join(home, 'skills'), path.join(home, 'antigravity-cli', 'skills'), path.join(data, 'builtin', 'skills'))
  const files = new Map<string, string>()
  const read = async (dir: string, prefix = '') =>
    (await skillsIn(dir)).map(skill => [skillCommandKey(prefix + skill.name, skill.description), path.join(skill.dir, 'SKILL.md')] as const)
  const plugins = path.join(config, 'plugins')
  const pluginNames = await readdir(plugins).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return []
    throw error
  })
  const lists = await Promise.all([
    ...[...new Set(dirs)].map(dir => read(dir)),
    ...pluginNames.map(name => read(path.join(plugins, name, 'skills'), name + ':'))
  ])
  for (const list of lists) for (const [key, file] of list) if (!files.has(key)) files.set(key, file)
  return files
}
