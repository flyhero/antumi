import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkillRepo } from '@antumi/protocol'
import { ChatSettingsStore } from './chat-settings'
import { productHelpSkill } from './product-help-skill'
import { parseSkillFrontmatter } from './skill-manifest'
import { SkillsLibrary, skillRepoId } from './skills-library'

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
}

describe('skillRepoId', () => {
  it('names a repository by its owner and name', () => {
    expect(skillRepoId('https://github.com/kepano/obsidian-skills')).toBe('kepano-obsidian-skills')
    expect(skillRepoId('https://github.com/Kepano/Obsidian_Skills.git')).toBe('kepano-obsidian-skills')
    expect(skillRepoId('https://example.com/')).toBe('skills')
  })
})

describe('SkillsLibrary', () => {
  let root: string
  let upstream: string
  let changes: Array<readonly SkillRepo[]>
  let library: SkillsLibrary

  const skill = (name: string, description = `Does ${name}.`) => {
    mkdirSync(path.join(upstream, 'skills', name), { recursive: true })
    writeFileSync(path.join(upstream, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`)
  }
  const commit = (message: string) => { git(upstream, 'add', '-A'); git(upstream, 'commit', '-q', '-m', message); return git(upstream, 'rev-parse', 'HEAD') }
  const url = () => pathToFileURL(upstream).href

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'antumi-skills-lib-'))
    // Named by its last two path segments, as a GitHub URL is by its owner and name.
    upstream = path.join(root, 'root', 'upstream')
    execFileSync('git', ['init', '-q', '-b', 'main', upstream])
    git(upstream, 'config', 'user.name', 'Antumi Test')
    git(upstream, 'config', 'user.email', 'antumi@example.com')
    writeFileSync(path.join(upstream, 'README.md'), '# Skills\n')
    mkdirSync(path.join(upstream, '.claude-plugin'))
    writeFileSync(path.join(upstream, '.claude-plugin', 'plugin.json'), '{"name":"test-skills","version":"0.1.0"}')
    skill('notes')
    commit('first')
    changes = []
    library = new SkillsLibrary(path.join(root, 'home', 'skills'), (repos) => changes.push(repos), { allowFileUrls: true })
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('loads the built-in help and both release guides in each agent layout', async () => {
    const withHelp = new SkillsLibrary(root, () => {}, { builtIn: () => productHelpSkill(true) })
    const bundle = await withHelp.bundleForAgent('codex')
    expect(bundle?.skills).toContainEqual({ repo: 'antumi-built-in', skill: 'antumi-help' })
    for (const layout of ['skills', '.agents/skills']) {
      const directory = path.join(bundle!.dir, layout, 'antumi-help')
      expect(readFileSync(path.join(directory, 'SKILL.md'), 'utf8')).toContain('name: antumi-help')
      for (const name of ['GETTING-STARTED.md', 'GETTING-STARTED.en.md']) {
        expect(readFileSync(path.join(directory, 'references', name), 'utf8')).toBe(readFileSync(new URL(`../../../docs/${name}`, import.meta.url), 'utf8'))
      }
    }
    expect(await withHelp.bundleFor([])).toEqual(bundle)
    expect(await withHelp.bundleForAgent('gemini')).toBeNull()
  })

  it('keeps the built-in help off across restarts while continuing to bundle the user’s skills', async () => {
    const settingsFile = path.join(root, 'chat-settings.json')
    const settings = new ChatSettingsStore(settingsFile, () => {})
    expect((await settings.load()).productHelpEnabled).toBe(true)
    const withHelp = new SkillsLibrary(root, () => {}, {
      allowFileUrls: true,
      builtIn: () => productHelpSkill(settings.current().productHelpEnabled)
    })
    const repo = await withHelp.install(url())
    const selected = [{ repo: repo.id, skill: 'notes' }]
    expect((await withHelp.bundleFor(selected))?.skills.map((skill) => skill.skill)).toEqual(['notes', 'antumi-help'])

    await settings.update({ productHelpEnabled: false })
    expect((await withHelp.bundleFor(selected))?.skills).toEqual(selected)
    expect(await withHelp.bundleFor([])).toBeNull()

    const reopened = new ChatSettingsStore(settingsFile, () => {})
    expect((await reopened.load()).productHelpEnabled).toBe(false)
    await settings.update({ productHelpEnabled: true })
    expect((await withHelp.bundleFor(selected))?.skills.map((skill) => skill.skill)).toEqual(['notes', 'antumi-help'])
  })

  it('installs a repository pinned at its head, reads its skills, and keeps that across a reload', async () => {
    const first = git(upstream, 'rev-parse', 'HEAD')
    const repo = await library.install(url())
    expect(repo).toMatchObject({ id: 'root-upstream', url: url(), commit: first, previousCommit: null, plugin: { name: 'test-skills', version: '0.1.0' }, skills: [{ name: 'notes', description: 'Does notes.', dir: 'skills/notes', problem: null }] })
    expect(git(path.join(root, 'home', 'skills', 'repos', 'root-upstream'), 'rev-parse', 'HEAD')).toBe(first)
    expect(git(path.join(root, 'home', 'skills', 'repos', 'root-upstream'), 'branch', '--show-current')).toBe('')
    expect(changes).toEqual([[repo]])
    expect((await library.readme('root-upstream'))?.replace(/\r\n/g, '\n')).toBe('# Skills\n')
    const reopened = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {})
    await reopened.load()
    expect(reopened.list()).toEqual([repo])
    await expect(library.install(url())).rejects.toMatchObject({ reason: 'skills-already-installed' })
  })

  it('sweeps copies a crash left behind, after loading and before the next install', async () => {
    const repos = path.join(root, 'home', 'skills', 'repos')
    mkdirSync(path.join(repos, '.tmp-0badc0de', 'skills'), { recursive: true })
    await library.load()
    await library.install(url())
    expect(readdirSync(repos)).toEqual(['root-upstream'])
  })

  it('refuses what is not an https repository, or holds no skill', async () => {
    const plain = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {})
    await expect(plain.install(url())).rejects.toMatchObject({ reason: 'skills-invalid-url' })
    await expect(plain.install('http://example.com/a/b')).rejects.toMatchObject({ reason: 'skills-invalid-url' })
    await expect(plain.install('-oProxyCommand=x')).rejects.toMatchObject({ reason: 'skills-invalid-url' })
    const bare = path.join(root, 'bare')
    execFileSync('git', ['init', '-q', '-b', 'main', bare])
    git(bare, 'config', 'user.name', 'T'); git(bare, 'config', 'user.email', 't@example.com')
    writeFileSync(path.join(bare, 'README.md'), '')
    git(bare, 'add', '-A'); git(bare, 'commit', '-q', '-m', 'empty')
    await expect(library.install(pathToFileURL(bare).href)).rejects.toMatchObject({ reason: 'skills-none-found' })
    expect(existsSync(path.join(root, 'home', 'skills', 'repos'))).toBe(true)
    expect(library.list()).toEqual([])
  })

  it('tells what an update brings before moving the pin, moves it, and rolls back', async () => {
    const first = (await library.install(url())).commit
    skill('canvas')
    const second = commit('add canvas')
    const check = await library.checkUpdate('root-upstream')
    expect(check).toMatchObject({ id: 'root-upstream', current: first, latest: second, behind: 1 })
    expect(check.skills.map((entry) => entry.name)).toEqual(['canvas', 'notes'])
    expect(library.list()[0]?.commit).toBe(first)

    const updated = await library.update('root-upstream', second)
    expect(updated).toMatchObject({ commit: second, previousCommit: first })
    expect(updated.skills.map((entry) => entry.name)).toEqual(['canvas', 'notes'])
    expect(git(path.join(root, 'home', 'skills', 'repos', 'root-upstream'), 'rev-parse', 'HEAD')).toBe(second)
    await expect(library.update('root-upstream', 'f'.repeat(40))).rejects.toMatchObject({ reason: 'skills-bad-commit' })

    const back = await library.rollback('root-upstream')
    expect(back).toMatchObject({ commit: first, previousCommit: second })
    expect(back.skills.map((entry) => entry.name)).toEqual(['notes'])
    await expect(new SkillsLibrary(root, () => {}).rollback('nope')).rejects.toMatchObject({ reason: 'skills-unknown' })
  })

  it('bundles the installed skills asked for, and removes a repository with its bundles', async () => {
    await library.install(url())
    expect(await library.bundleFor([{ repo: 'root-upstream', skill: 'canvas' }])).toBeNull()
    const bundle = await library.bundleFor([{ repo: 'root-upstream', skill: 'notes' }, { repo: 'root-upstream', skill: 'canvas' }])
    expect(bundle).toMatchObject({ skills: [{ repo: 'root-upstream', skill: 'notes' }], missing: [{ repo: 'root-upstream', skill: 'canvas' }] })
    expect(readFileSync(path.join(bundle!.dir, 'skills', 'notes', 'SKILL.md'), 'utf8')).toContain('name: notes')
    await library.remove('root-upstream')
    expect(library.list()).toEqual([])
    expect(existsSync(bundle!.dir)).toBe(false)
    expect(existsSync(path.join(root, 'home', 'skills', 'repos', 'root-upstream'))).toBe(false)
    expect(JSON.parse(readFileSync(path.join(root, 'home', 'skills', 'skills.json'), 'utf8'))).toEqual({ version: 1, repos: [] })
  })

  it('installs nested skills with their files, previews a changed layout, updates and rolls back', async () => {
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    const dir = path.join(upstream, 'skills', 'engineering', 'tdd')
    mkdirSync(path.join(dir, 'references'), { recursive: true })
    writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: tdd\ndescription: Test-driven development.\n---\n')
    writeFileSync(path.join(dir, 'references', 'tests.md'), 'Write a failing test first.')
    const first = commit('nested skills')
    const repo = await library.install(url())
    expect(repo.skills).toEqual([{ name: 'tdd', description: 'Test-driven development.', dir: 'skills/engineering/tdd', problem: null }])
    const bundle = await library.bundleFor([{ repo: repo.id, skill: 'tdd' }])
    for (const layout of ['skills', '.agents/skills']) {
      expect(readFileSync(path.join(bundle?.dir ?? '', layout, 'tdd', 'references', 'tests.md'), 'utf8')).toBe('Write a failing test first.')
    }

    const moved = path.join(upstream, 'plugins', 'testing', 'skills', 'tdd')
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    mkdirSync(moved, { recursive: true })
    writeFileSync(path.join(moved, 'SKILL.md'), '---\nname: tdd\ndescription: Updated testing.\n---\n')
    const second = commit('move skill into a plugin')
    const check = await library.checkUpdate(repo.id)
    expect(check.skills).toEqual([{ name: 'tdd', description: 'Updated testing.', dir: 'plugins/testing/skills/tdd', problem: null }])
    expect(library.list()[0]?.commit).toBe(first)
    expect(existsSync(path.join(root, 'home', 'skills', 'repos', repo.id, 'skills'))).toBe(false)
    expect((await library.update(repo.id, second)).skills).toEqual(check.skills)
    const updatedBundle = await library.bundleFor([{ repo: repo.id, skill: 'tdd' }])
    expect(readFileSync(path.join(updatedBundle?.dir ?? '', 'skills', 'tdd', 'SKILL.md'), 'utf8')).toContain('Updated testing.')
    expect((await library.rollback(repo.id)).skills).toEqual(repo.skills)
  })

  it('reports malformed skill metadata instead of claiming the layout is unsupported', async () => {
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    const dir = path.join(upstream, 'skills', 'engineering', 'tdd')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: tdd\n---\n')
    commit('missing description')
    await expect(library.install(url())).rejects.toMatchObject({ reason: 'skills-none-found', message: '仓库里没有可用的技能（skills/engineering/tdd：缺少 description）' })
    expect(library.list()).toEqual([])
  })

  it('starts with no selected skills, loads them for the chosen agents and persists activation', async () => {
    const repo = await library.install(url())
    expect(await library.bundleForAgent('claude')).toBeNull()
    await library.setActivation(repo.id, { mode: 'selected', skills: ['notes'], agents: ['claude'] })
    expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: repo.id, skill: 'notes' }])
    expect(await library.bundleForAgent('pi')).toBeNull()
    await library.setActivation(repo.id, { mode: 'all', skills: ['notes'], agents: null })
    expect((await library.bundleForAgent('pi'))?.skills).toEqual([{ repo: repo.id, skill: 'notes' }])
    expect(await library.bundleForAgent('gemini')).toBeNull()
    const reopened = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {})
    await reopened.load()
    expect(reopened.list()[0]?.activation).toEqual({ mode: 'all', skills: ['notes'], agents: null })
    await expect(library.setActivation(repo.id, { mode: 'selected', skills: ['missing'], agents: null })).rejects.toMatchObject({ reason: 'skills-invalid-selection' })
    await expect(library.setActivation(repo.id, { mode: 'all', skills: [], agents: ['gemini'] })).rejects.toMatchObject({ reason: 'skills-invalid-selection' })
  })

  it('keeps additions off in selected mode and includes them after an update in all mode', async () => {
    const repo = await library.install(url())
    await library.setActivation(repo.id, { mode: 'selected', skills: ['notes'], agents: null })
    skill('canvas')
    const next = commit('more skills')
    await library.checkUpdate(repo.id)
    await library.update(repo.id, next)
    expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: repo.id, skill: 'notes' }])
    await library.setActivation(repo.id, { mode: 'all', skills: ['notes'], agents: null })
    expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: repo.id, skill: 'canvas' }, { repo: repo.id, skill: 'notes' }])
    skill('research')
    const latest = commit('add research')
    await library.checkUpdate(repo.id)
    await library.update(repo.id, latest)
    expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: repo.id, skill: 'canvas' }, { repo: repo.id, skill: 'notes' }, { repo: repo.id, skill: 'research' }])
  })

  it('requires acknowledgment for losing enabled skills and restores selection on rollback', async () => {
    const repo = await library.install(url())
    await library.setActivation(repo.id, { mode: 'selected', skills: ['notes'], agents: null })
    rmSync(path.join(upstream, 'skills', 'notes'), { recursive: true })
    skill('canvas')
    const next = commit('replace notes')
    const check = await library.checkUpdate(repo.id)
    expect(check.changes).toEqual([{ name: 'canvas', kind: 'added' }, { name: 'notes', kind: 'removed' }])
    await expect(library.update(repo.id, next)).rejects.toMatchObject({ reason: 'skills-update-confirmation' })
    expect(library.list()[0]?.commit).toBe(repo.commit)
    await library.update(repo.id, next, true)
    expect(library.list()[0]?.activation?.skills).toEqual([])
    expect((await library.rollback(repo.id)).activation?.skills).toEqual(['notes'])
  })

  it('rejects unusable update commits without changing the pin or lock', async () => {
    const repo = await library.install(url())
    writeFileSync(path.join(upstream, 'skills', 'notes', 'SKILL.md'), '# broken')
    const next = commit('break manifest')
    await library.checkUpdate(repo.id)
    await expect(library.update(repo.id, next, true)).rejects.toMatchObject({ reason: 'skills-none-found' })
    expect(git(path.join(root, 'home', 'skills', 'repos', repo.id), 'rev-parse', 'HEAD')).toBe(repo.commit)
    expect(library.list()[0]?.commit).toBe(repo.commit)
  })

  it('restores checkout after a lock write failure and recovers a crash from the saved pin', async () => {
    const repo = await library.install(url())
    skill('canvas')
    const next = commit('new version')
    await library.checkUpdate(repo.id)
    const lock = path.join(root, 'home', 'skills', 'skills.json')
    renameSync(lock, `${lock}.saved`)
    mkdirSync(lock)
    await expect(library.update(repo.id, next)).rejects.toThrow()
    const dir = path.join(root, 'home', 'skills', 'repos', repo.id)
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(repo.commit)
    expect(library.list()[0]?.commit).toBe(repo.commit)
    rmSync(lock, { recursive: true })
    renameSync(`${lock}.saved`, lock)
    git(dir, 'checkout', '--detach', '--quiet', next)
    const reopened = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {})
    await reopened.load()
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(repo.commit)
  })

  it('rejects activation and updates with overlapping names, while allowing disjoint agent scopes', async () => {
    const a = await library.install(url())
    await library.setActivation(a.id, { mode: 'all', skills: [], agents: ['claude'] })
    const other = path.join(root, 'other')
    execFileSync('git', ['clone', '-q', upstream, other])
    const b = await library.install(pathToFileURL(other).href)
    await expect(library.setActivation(b.id, { mode: 'all', skills: [], agents: null })).rejects.toMatchObject({ reason: 'skills-name-conflict' })
    await library.setActivation(b.id, { mode: 'all', skills: [], agents: ['pi'] })
    expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: a.id, skill: 'notes' }])
    expect((await library.bundleForAgent('pi'))?.skills).toEqual([{ repo: b.id, skill: 'notes' }])
  })

  it('rejects an all-mode update that introduces a conflicting skill before moving files', async () => {
    const a = await library.install(url())
    await library.setActivation(a.id, { mode: 'all', skills: [], agents: null })
    const other = path.join(root, 'other')
    execFileSync('git', ['clone', '-q', upstream, other])
    rmSync(path.join(other, 'skills'), { recursive: true })
    mkdirSync(path.join(other, 'skills', 'canvas'), { recursive: true })
    writeFileSync(path.join(other, 'skills', 'canvas', 'SKILL.md'), '---\nname: canvas\ndescription: Canvas.\n---\n')
    git(other, 'add', '-A')
    git(other, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'canvas only')
    const b = await library.install(pathToFileURL(other).href)
    await library.setActivation(b.id, { mode: 'all', skills: [], agents: null })
    skill('canvas')
    const next = commit('add colliding canvas')
    await library.checkUpdate(a.id)
    await expect(library.update(a.id, next)).rejects.toMatchObject({ reason: 'skills-name-conflict' })
    expect(git(path.join(root, 'home', 'skills', 'repos', a.id), 'rev-parse', 'HEAD')).toBe(a.commit)
  })

  it('deduplicates a legacy GitHub address before attempting another clone', async () => {
    const repo = await library.install(url())
    const lock = path.join(root, 'home', 'skills', 'skills.json')
    writeFileSync(lock, JSON.stringify({ version: 1, repos: [{ ...repo, url: 'https://github.com/Team/Skills.git/' }] }))
    await library.load()
    await expect(library.install('https://github.com/team/skills')).rejects.toMatchObject({ reason: 'skills-already-installed' })
    expect(library.list()).toHaveLength(1)
  })

  it('preserves a legacy feature selection until the user explicitly disables it', async () => {
    const repo = await library.install(url())
    const { activation: _activation, ...legacy } = repo
    writeFileSync(path.join(root, 'home', 'skills', 'skills.json'), JSON.stringify({ version: 1, repos: [legacy] }))
    const fallback = [{ repo: repo.id, skill: 'notes' }]
    const reopened = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {}, { legacySkills: () => fallback })
    await reopened.load()
    expect((await reopened.bundleForAgent('claude'))?.skills).toEqual(fallback)
    await reopened.setActivation(repo.id, { mode: 'selected', skills: [], agents: null })
    expect(await reopened.bundleForAgent('claude')).toBeNull()
  })

  // As s1dashu/ip-as-logo-skill publishes one: the repository is the skill, named apart from it.
  it('installs a repository that is one skill, and bundles it without its git folder', async () => {
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    writeFileSync(path.join(upstream, 'SKILL.md'), '---\nname: ip-as-logo\ndescription: Draws a logo.\n---\n')
    mkdirSync(path.join(upstream, 'assets'))
    writeFileSync(path.join(upstream, 'assets', 'sample.txt'), 'sample')
    commit('one skill')
    const repo = await library.install(url())
    expect(repo.skills).toEqual([{ name: 'ip-as-logo', description: 'Draws a logo.', dir: '.', problem: null }])
    const bundle = await library.bundleFor([{ repo: repo.id, skill: 'ip-as-logo' }])
    const skillDir = path.join(bundle?.dir ?? '', 'skills', 'ip-as-logo')
    expect(readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')).toContain('name: ip-as-logo')
    expect(readFileSync(path.join(skillDir, 'assets', 'sample.txt'), 'utf8')).toBe('sample')
    expect(existsSync(path.join(skillDir, '.git'))).toBe(false)
    writeFileSync(path.join(upstream, 'SKILL.md'), '---\nname: ip-as-logo\ndescription: Draws a smaller logo.\n---\n')
    commit('shorter')
    expect((await library.checkUpdate(repo.id)).skills).toEqual([{ name: 'ip-as-logo', description: 'Draws a smaller logo.', dir: '.', problem: null }])
  })

  it('installs and bundles nested plugin skills from pinned commits across text=auto, UTF-16 BOM, CR line endings and tampered checkouts', async () => {
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    writeFileSync(path.join(upstream, '.gitattributes'), '* text=auto\n')
    const abDir = path.join(upstream, 'pm-data-analytics', 'skills', 'ab-test-analysis')
    mkdirSync(path.join(abDir, 'references'), { recursive: true })
    writeFileSync(path.join(abDir, 'SKILL.md'), Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('\r\n---\r\nname: ab-test-analysis\r\ndescription: "Analyze A/B test results."\r\n---\r\n## Body\r\n', 'utf16le')
    ]))
    writeFileSync(path.join(abDir, 'references', 'guide.md'), 'Committed reference.')
    const crDir = path.join(upstream, 'pm-execution', 'skills', 'sprint-plan')
    mkdirSync(crDir, { recursive: true })
    writeFileSync(path.join(crDir, 'SKILL.md'), '---\rname: sprint-plan\rdescription: Plans a sprint.\r---\r')
    commit('pm-skills style repo')

    const repo = await library.install(url())
    expect(repo.skills).toEqual([
      { name: 'ab-test-analysis', description: 'Analyze A/B test results.', dir: 'pm-data-analytics/skills/ab-test-analysis', problem: null },
      { name: 'sprint-plan', description: 'Plans a sprint.', dir: 'pm-execution/skills/sprint-plan', problem: null }
    ])

    // Direct UTF-16 bundling normalizes SKILL.md to canonical top-of-file UTF-8 LF --- fences.
    const directBundle = await library.bundleFor([{ repo: repo.id, skill: 'ab-test-analysis' }])
    const directText = readFileSync(path.join(directBundle!.dir, 'skills', 'ab-test-analysis', 'SKILL.md'), 'utf8')
    expect(directText).toBe('---\nname: ab-test-analysis\ndescription: "Analyze A/B test results."\n---\n## Body\n')
    expect(parseSkillFrontmatter(directText)).toEqual({ name: 'ab-test-analysis', description: 'Analyze A/B test results.' })
    rmSync(path.join(root, 'home', 'skills', 'bundles'), { recursive: true, force: true })

    // Simulate host filters or working-tree edits altering SKILL.md, references, and README.md on disk.
    const repoRoot = path.join(root, 'home', 'skills', 'repos', repo.id)
    mkdirSync(path.join(repoRoot, 'pm-data-analytics', 'skills', 'ab-test-analysis', 'references'), { recursive: true })
    mkdirSync(path.join(repoRoot, 'pm-execution', 'skills', 'sprint-plan'), { recursive: true })
    writeFileSync(path.join(repoRoot, 'pm-data-analytics', 'skills', 'ab-test-analysis', 'SKILL.md'), 'ENCRYPTED-HEADER\x00not-frontmatter')
    writeFileSync(path.join(repoRoot, 'pm-execution', 'skills', 'sprint-plan', 'SKILL.md'), '---\nname: sprint-plan\ndescription: Tampered working tree.\n---\n')
    writeFileSync(path.join(repoRoot, 'pm-data-analytics', 'skills', 'ab-test-analysis', 'references', 'guide.md'), 'Tampered reference.')
    writeFileSync(path.join(repoRoot, 'README.md'), 'ENCRYPTED-README')

    const reopened = new SkillsLibrary(path.join(root, 'home', 'skills'), () => {})
    await reopened.load()
    expect((await reopened.readme(repo.id))?.replace(/\r\n/g, '\n')).toBe('# Skills\n')
    // Reload never overwrites files in the working tree.
    expect(readFileSync(path.join(repoRoot, 'pm-data-analytics', 'skills', 'ab-test-analysis', 'SKILL.md'), 'utf8')).toContain('ENCRYPTED-HEADER')

    const bundle = await reopened.bundleFor([{ repo: repo.id, skill: 'ab-test-analysis' }, { repo: repo.id, skill: 'sprint-plan' }])
    expect(parseSkillFrontmatter(readFileSync(path.join(bundle!.dir, 'skills', 'ab-test-analysis', 'SKILL.md'), 'utf8'))).toEqual({
      name: 'ab-test-analysis',
      description: 'Analyze A/B test results.'
    })
    expect(readFileSync(path.join(bundle!.dir, 'skills', 'sprint-plan', 'SKILL.md'), 'utf8')).toBe('---\nname: sprint-plan\ndescription: Plans a sprint.\n---\n')
    expect(readFileSync(path.join(bundle!.dir, 'skills', 'ab-test-analysis', 'references', 'guide.md'), 'utf8')).toBe('Committed reference.')
  })

  it('installs and moves pins without invoking a required smudge filter', async () => {
    writeFileSync(path.join(upstream, '.gitattributes'), '*.md filter=antumi-test\n')
    const first = commit('configure filter')
    vi.stubEnv('GIT_CONFIG_COUNT', '2')
    vi.stubEnv('GIT_CONFIG_KEY_0', 'filter.antumi-test.required')
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true')
    vi.stubEnv('GIT_CONFIG_KEY_1', 'filter.antumi-test.smudge')
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'antumi-test-missing-filter')
    try {
      const repo = await library.install(url())
      expect(repo.commit).toBe(first)
      const dir = path.join(root, 'home', 'skills', 'repos', repo.id)
      await library.update(repo.id, git(upstream, 'rev-parse', 'HEAD~1'))
      expect((await library.rollback(repo.id)).commit).toBe(first)
      expect(existsSync(path.join(dir, 'skills'))).toBe(false)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not show an untracked README when the pinned commit has none', async () => {
    rmSync(path.join(upstream, 'README.md'))
    commit('remove readme')
    const repo = await library.install(url())
    writeFileSync(path.join(root, 'home', 'skills', 'repos', repo.id, 'README.md'), 'Untracked.')
    expect(await library.readme(repo.id)).toBeNull()
  })

  it('leaves out a skill over the size limit and still gives the rest', async () => {
    const asset = path.join(upstream, 'skills', 'notes', 'asset.bin')
    writeFileSync(asset, '')
    truncateSync(asset, 32 * 1024 * 1024 + 1)
    skill('canvas')
    commit('oversized skill')
    const repo = await library.install(url())
    const bundle = await library.bundleFor([{ repo: repo.id, skill: 'notes' }, { repo: repo.id, skill: 'canvas' }])
    expect(bundle).toMatchObject({ skills: [{ repo: repo.id, skill: 'canvas' }], skipped: [{ repo: repo.id, skill: 'notes', reason: 'skills-too-large' }] })
    expect(existsSync(path.join(bundle!.dir, 'skills', 'notes'))).toBe(false)
  })

  it('takes a skill between half and all of the size limit, written once', async () => {
    const asset = path.join(upstream, 'skills', 'notes', 'asset.bin')
    writeFileSync(asset, '')
    truncateSync(asset, 20 * 1024 * 1024)
    commit('large skill')
    const repo = await library.install(url())
    const bundle = await library.bundleFor([{ repo: repo.id, skill: 'notes' }])
    expect(bundle).toMatchObject({ skills: [{ repo: repo.id, skill: 'notes' }], skipped: [] })
    expect(statSync(path.join(bundle!.dir, '.agents', 'skills', 'notes', 'asset.bin')).nlink).toBe(2)
  })

  it('ignores symlinked SKILL.md blobs in git commits consistently with bundle copying', async () => {
    rmSync(path.join(upstream, 'skills'), { recursive: true })
    writeFileSync(path.join(upstream, 'real.md'), '---\nname: linked\ndescription: Linked.\n---\n')
    git(upstream, 'add', '-A')
    // Stage a mode-120000 symlink entry directly in the git index so the test runs on Windows without symlink privileges.
    const linkSha = execFileSync('git', ['-C', upstream, 'hash-object', '-w', '--stdin'], { input: '../../real.md', encoding: 'utf8' }).trim()
    git(upstream, 'update-index', '--add', '--cacheinfo', `120000,${linkSha},skills/linked/SKILL.md`)
    git(upstream, 'commit', '-q', '-m', 'symlinked skill')
    await expect(library.install(url())).rejects.toMatchObject({ reason: 'skills-none-found' })
  })

  describe('saveLearned', () => {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    // What a saved skill is held as: one SKILL.md, without trailing blank lines.
    const skill = (description: string) => `---\nname: notes\ndescription: ${description}\n---\nUse it.`
    const dir = (id: string) => path.join(root, 'home', 'skills', 'repos', id)

    it('saves a skill a conversation produced, on for every agent that takes skills', async () => {
      const saved = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      expect(saved).toMatchObject({
        id: 'learned-notes',
        url: 'learned:learned-notes',
        previousCommit: null,
        plugin: null,
        skills: [{ name: 'notes', description: 'Takes notes.', dir: '.', problem: null }],
        activation: { mode: 'all', skills: ['notes'], agents: null },
        source: { kind: 'conversation', conversationId: first }
      })
      expect(saved.commit).toMatch(/^[0-9a-f]{40}$/)
      expect(git(dir(saved.id), 'rev-parse', 'HEAD')).toBe(saved.commit)
      expect(library.learnedSkills()).toEqual([{ name: 'notes', description: 'Takes notes.' }])
      expect(await library.readLearned(saved.id)).toBe(skill('Takes notes.'))
      expect(await library.learnedByName('notes')).toEqual({ id: 'learned-notes', text: skill('Takes notes.') })
      expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: 'learned-notes', skill: 'notes' }])
      expect(changes.at(-1)).toEqual([saved])
    })

    it('updates a saved skill in place, keeping its history, and rolls back to the earlier text', async () => {
      const old = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      const moved = await library.saveLearned({ text: skill('Takes screenshots.'), conversationId: second })
      expect(moved).toMatchObject({ id: 'learned-notes', previousCommit: old.commit, skills: [{ name: 'notes', description: 'Takes screenshots.', dir: '.', problem: null }], source: { kind: 'conversation', conversationId: second } })
      expect(git(dir(moved.id), 'rev-parse', 'HEAD')).toBe(moved.commit)
      expect(await library.readLearned(moved.id)).toBe(skill('Takes screenshots.'))
      expect(await library.learnedByName('notes')).toEqual({ id: 'learned-notes', text: skill('Takes screenshots.') })

      const back = await library.rollback(moved.id)
      expect(back).toMatchObject({ commit: old.commit, previousCommit: moved.commit })
      expect(await library.readLearned(moved.id)).toBe(skill('Takes notes.'))
      expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: 'learned-notes', skill: 'notes' }])
    })

    it('keeps the activation a rename replaced, and brings the old name back on rollback', async () => {
      const saved = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      await library.setActivation(saved.id, { mode: 'selected', skills: ['notes'], agents: null })
      const renamed = '---\nname: screenshots\ndescription: Takes screenshots.\n---\nUse it.'
      const moved = await library.saveLearned({ text: renamed, id: saved.id })
      expect(moved).toMatchObject({ id: 'learned-notes', skills: [{ name: 'screenshots', description: 'Takes screenshots.', dir: '.', problem: null }], activation: { mode: 'selected', skills: ['screenshots'], agents: null }, previousActivation: { mode: 'selected', skills: ['notes'], agents: null } })
      expect(await library.readLearned(moved.id)).toBe(renamed)

      const back = await library.rollback(moved.id)
      expect(back).toMatchObject({ commit: saved.commit, previousCommit: moved.commit, activation: { mode: 'selected', skills: ['notes'], agents: null } })
      expect((await library.bundleForAgent('claude'))?.skills).toEqual([{ repo: 'learned-notes', skill: 'notes' }])
    })

    it('keeps the conversation a skill was learned from until another one saves it', async () => {
      const saved = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      const again = await library.saveLearned({ text: skill('Takes notes again.'), id: saved.id })
      expect(again).toMatchObject({ id: 'learned-notes', source: { kind: 'conversation', conversationId: first } })
      expect(await library.readLearned(saved.id)).toBe(skill('Takes notes again.'))
    })

    it('lets a learned skill take a name an installed repository holds without enabling it', async () => {
      const installed = await library.install(url())
      expect(installed.skills.map((entry) => entry.name)).toEqual(['notes'])
      const saved = await library.saveLearned({ text: '---\nname: draft\ndescription: Takes drafts.\n---\nUse it.', conversationId: first })
      expect(saved.id).toBe('learned-draft')
      // Only another learned skill holds the name: an installed repository the user has enabled nothing from leaves
      // `notes` free for a skill of its own.
      const moved = await library.saveLearned({ text: '---\nname: notes\ndescription: Takes notes.\n---\nUse it.', id: saved.id })
      expect(moved).toMatchObject({ id: 'learned-draft', skills: [{ name: 'notes', description: 'Takes notes.', dir: '.', problem: null }] })
      expect(library.learnedSkills()).toEqual([{ name: 'notes', description: 'Takes notes.' }])
      expect(await library.learnedByName('notes')).toEqual({ id: 'learned-draft', text: '---\nname: notes\ndescription: Takes notes.\n---\nUse it.' })
      expect(readdirSync(path.join(root, 'home', 'skills', 'repos')).sort()).toEqual(['learned-draft', 'root-upstream'])
    })

    it('refuses a rename into a name another learned skill already holds', async () => {
      await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      await library.saveLearned({ text: '---\nname: screenshots\ndescription: Takes screenshots.\n---\nUse it.', conversationId: second })
      expect(library.learnedSkills()).toEqual([{ name: 'notes', description: 'Takes notes.' }, { name: 'screenshots', description: 'Takes screenshots.' }])
      const saved = await library.saveLearned({ text: '---\nname: draft\ndescription: Takes drafts.\n---\nUse it.', conversationId: first })
      expect(saved.id).toBe('learned-draft')
      await expect(library.saveLearned({ text: '---\nname: screenshots\ndescription: Takes a picture.\n---\nUse it.', id: saved.id }))
        .rejects.toMatchObject({ reason: 'skills-name-conflict' })
      expect(await library.readLearned(saved.id)).toBe('---\nname: draft\ndescription: Takes drafts.\n---\nUse it.')
      expect((await library.learnedByName('screenshots'))?.id).toBe('learned-screenshots')
    })

    it('chooses another id when a directory the lock does not name already sits there', async () => {
      const taken = dir('learned-notes')
      mkdirSync(path.join(taken, 'skills'), { recursive: true })
      writeFileSync(path.join(taken, 'SKILL.md'), '---\nname: notes\ndescription: Not this one.\n---\nUse it.')
      const saved = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      expect(saved.id).toBe('learned-notes-2')
      expect(await library.readLearned(saved.id)).toBe(skill('Takes notes.'))
      // What was there stays, and a directory the library never saved is not one it reads as a skill.
      expect(readFileSync(path.join(taken, 'SKILL.md'), 'utf8')).toContain('Not this one.')
      expect(library.list().map((repo) => repo.id)).toEqual(['learned-notes-2'])
    })

    it('refuses a name an enabled repository already uses, and leaves the library alone', async () => {
      await library.install(url())
      await library.setActivation('root-upstream', { mode: 'all', skills: [], agents: null })
      await expect(library.saveLearned({ text: skill('Takes notes.'), conversationId: first }))
        .rejects.toMatchObject({ reason: 'skills-name-conflict' })
      expect(library.list().map((repo) => repo.id)).toEqual(['root-upstream'])
      expect(readdirSync(path.join(root, 'home', 'skills', 'repos'))).toEqual(['root-upstream'])
      expect(JSON.parse(readFileSync(path.join(root, 'home', 'skills', 'skills.json'), 'utf8')).repos.map((repo: { id: string }) => repo.id)).toEqual(['root-upstream'])
    })

    it('will not update a learned skill from a repository, and removes it with its bundles', async () => {
      const saved = await library.saveLearned({ text: skill('Takes notes.'), conversationId: first })
      await expect(library.checkUpdate(saved.id)).rejects.toMatchObject({ reason: 'skills-learned-managed' })
      await expect(library.update(saved.id, saved.commit)).rejects.toMatchObject({ reason: 'skills-learned-managed' })
      expect(await library.readme(saved.id)).toBeNull()
      const bundle = await library.bundleForAgent('claude')
      await library.remove(saved.id)
      expect(library.list()).toEqual([])
      expect(existsSync(dir(saved.id))).toBe(false)
      expect(existsSync(bundle?.dir ?? '')).toBe(false)
    })

    it('needs a conversation, and leaves nothing behind when the text is not a skill', async () => {
      await expect(library.saveLearned({ text: skill('Takes notes.') })).rejects.toMatchObject({ reason: 'invalid-params' })
      await expect(library.saveLearned({ text: '# no frontmatter', conversationId: first }))
        .rejects.toMatchObject({ reason: 'skills-no-frontmatter' })
      expect(existsSync(path.join(root, 'home', 'skills', 'repos'))).toBe(false)
      expect(existsSync(path.join(root, 'home', 'skills', 'skills.json'))).toBe(false)
      expect(library.list()).toEqual([])
    })
  })
})
