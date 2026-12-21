import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PRODUCT_HELP_SKILL } from '@antumi/protocol'
import type { BundledSkill } from './skill-bundle'

const skillFile = new URL('./builtin-skills/antumi-help/SKILL.md', import.meta.url)
const guides = import.meta.url.endsWith('.mjs') ? new URL('./references/', skillFile) : new URL('../../../docs/', import.meta.url)

async function readHelpSkill(): Promise<BundledSkill> {
  const files = await Promise.all([
    { name: 'SKILL.md', source: skillFile },
    { name: 'references/GETTING-STARTED.md', source: new URL('GETTING-STARTED.md', guides) },
    { name: 'references/GETTING-STARTED.en.md', source: new URL('GETTING-STARTED.en.md', guides) }
  ].map(async ({ name, source }) => ({ name, text: await readFile(source, 'utf8') })))
  const commit = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 40)
  return { entry: { repo: 'antumi-built-in', commit, skill: PRODUCT_HELP_SKILL }, files }
}

let packedHelp: Promise<BundledSkill | null> | undefined

export function productHelpSkill(enabled: boolean): Promise<BundledSkill | null> {
  if (!enabled) return Promise.resolve(null)
  return packedHelp ??= readHelpSkill().catch((error: unknown) => {
    console.warn('[antumi-core] cannot load the bundled help skill:', error)
    return null
  })
}
