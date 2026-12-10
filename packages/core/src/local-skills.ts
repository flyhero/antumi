import { realpath } from 'node:fs/promises'
import { AGENT_KINDS, type AgentKind, type LocalSkillFolder } from '@antumi/protocol'
import { adapterOf } from './agents'
import { skillsIn } from './skill-manifest'

// The user's own skills, in the folders each agent loads by itself (its adapter's globalSkillDirs):
// what they already have, beside what Antumi installs. Only read, and only one level down, as the
// agents load them; a hidden folder (Codex's .system) is the agent's own.

type Dirs = (agent: AgentKind) => readonly string[]

const adapterDirs = (env: NodeJS.ProcessEnv): Dirs => (agent) => adapterOf(agent).globalSkillDirs?.(env) ?? []

// One entry per folder on disk, however many agents name it or by whatever link.
export async function localSkillFolders(dirsOf: Dirs = adapterDirs(process.env)): Promise<LocalSkillFolder[]> {
  const byReal = new Map<string, { dir: string; agents: AgentKind[] }>()
  for (const agent of AGENT_KINDS) {
    for (const dir of dirsOf(agent)) {
      const real = await realpath(dir).catch(() => null)
      if (real === null) continue
      const known = byReal.get(real)
      if (known) {
        if (!known.agents.includes(agent)) known.agents.push(agent)
      } else {
        byReal.set(real, { dir, agents: [agent] })
      }
    }
  }
  return Promise.all([...byReal.values()].map(async (folder) => ({ ...folder, skills: await skillsIn(folder.dir, { descriptionLimit: 300 }) })))
}
