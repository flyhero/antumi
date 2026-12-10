import path from 'node:path'
import { readdir, realpath } from 'node:fs/promises'
import type { SkillFileContext } from '../agent-adapter'
import { skillsIn } from '../../skill-manifest'
import { skillCommandKey } from '../../agent-commands'
import { gitTopLevel } from '../../workspace'
import { backendDataDir, effectiveGeminiHome } from './antigravity-backend'
import { antigravityProviderHome } from './antigravity-provider'

// agy reports skills and built-in commands alike. Only offer an inline reference when both the
// session advertises its name and we have its SKILL.md. Never promote arbitrary words to commands.
export async function antigravityInlineSkillFiles(stage: SkillFileContext): Promise<Map<string, string>> {
  // The managed 1.4.1 server reports only its own commands.
  if (stage.backend !== 'agy-cli' && !stage.route) return new Map()
  const home = stage.route ? antigravityProviderHome(stage.sessionsRoot, stage.conversationId, stage.route) : effectiveGeminiHome(stage.accountHome)
  const dirs: string[] = []
  const projectRoots = [stage.cwd, ...stage.extraDirs]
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
  const plugins = path.join(config, 'plugins')
  const pluginNames = await readdir(plugins).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES') return []
    throw error
  })
  const roots = [
    ...[...new Set(dirs)].map(dir => ({ dir, prefix: '' })),
    ...pluginNames.map(name => ({ dir: path.join(plugins, name, 'skills'), prefix: name + ':' }))
  ]
  const files = new Map<string, string>()
  for (const { dir, prefix } of roots) {
    for (const skill of await skillsIn(dir, { headerBytes: 64 * 1024 })) {
      const key = skillCommandKey(prefix + skill.name, skill.description)
      if (!files.has(key)) files.set(key, path.join(skill.dir, 'SKILL.md'))
    }
  }
  return files
}
