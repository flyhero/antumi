import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentKind, AgentProfile, ChatCatalog, SquadMember } from '@antumi/protocol'
import { setLocale } from './i18n'
import { agentPoster, groupSeats, listedMembers, posterModel, squadPoster, type PosterMember } from './poster'
import { POSTER_VARIABLES, PosterCard } from './components/PosterCard'

afterEach(() => setLocale('zh-CN'))

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const profile = AgentProfile.parse({ id: uuid(1), name: '绘图师', description: '画图', instructions: 'secret-instructions', agent: 'codex', archivedAt: null, createdAt: 0, updatedAt: 0 })
const member = (n: number, patch: Record<string, unknown> = {}) => SquadMember.parse({ id: uuid(n), name: `成员${n}`, agent: 'claude', role: 'secret-role', ...patch })
const people = (count: number): PosterMember[] => Array.from({ length: count }, (_, n) => ({ id: uuid(n), name: `成员${n}`, run: { agent: 'codex', modelProvider: null, model: null }, face: { id: uuid(n) }, finished: 0 }))
const html = (poster: Parameters<typeof PosterCard>[0]['poster'], description = true) => renderToStaticMarkup(createElement(PosterCard, { poster, shape: 'portrait', description }))

describe('agent poster', () => {
  it('says how much it finished, and nothing where that is none', () => {
    expect(html(agentPoster(profile, 19))).toContain('完成 19 次委派')
    expect(html(agentPoster(profile, 0))).not.toContain('委派')
  })

  it('says nothing of its instructions, and its description only when asked', () => {
    expect(html(agentPoster(profile, 1))).not.toContain('secret')
    expect(html(agentPoster(profile, 1))).toContain('画图')
    expect(html(agentPoster(profile, 1), false)).not.toContain('画图')
  })
})

describe('model names', () => {
  const run = { agent: 'opencode' as const, modelProvider: null, model: null }
  const model = (id: string, label: string, isDefault = false) => ({ id, label, description: null, efforts: [], isDefault })
  const catalog = ChatCatalog.parse({ models: [model('a/one', 'OpenCode / One', true), model('a/two', 'OpenCode / Two')] })

  it('names the picked model, else the default set in Antumi, else the agent\'s own', () => {
    expect(posterModel({ ...run, model: 'a/two' }, catalog, undefined)).toBe('Two')
    expect(posterModel(run, catalog, { opencode: { model: 'a/two' } })).toBe('Two')
    expect(posterModel({ ...run, modelProvider: 'p' }, catalog, { opencode: { model: 'a/two' } })).toBe('One')
    expect(posterModel(run, catalog, undefined)).toBe('One')
  })

  it('falls back to the id of a model not listed, and knows none without a list', () => {
    expect(posterModel({ ...run, model: 'b/three' }, catalog, undefined)).toBe('three')
    expect(posterModel(run, undefined, undefined)).toBeNull()
    expect(posterModel(run, ChatCatalog.parse({ models: [model('auto', 'Auto', true)] }), undefined)).toBeNull()
  })

  it('shows them only when asked, a tool\'s name standing in for one not known', () => {
    const poster = agentPoster(profile, 0)
    const shown = (modelOf?: () => string | null) => renderToStaticMarkup(createElement(PosterCard, { poster, shape: 'portrait', description: true, modelOf }))
    expect(shown(() => 'GPT-X')).toContain('Codex · GPT-X')
    expect(shown()).not.toContain('Codex ·')
    const team = renderToStaticMarkup(createElement(PosterCard, { poster: { kind: 'squad', name: '小队', description: '', members: people(2) }, shape: 'portrait', description: true, modelOf: () => null }))
    expect(team).toContain('<span class="poster-model">Codex</span>')
  })
})

describe('team poster', () => {
  const squad = { name: '小队', description: '', leaderId: uuid(3) }

  it('puts the leader first, and gives a saved agent the face it has now', () => {
    const avatar = { mascot: 'frog', color: 'mint' }
    const poster = squadPoster(squad, [member(2, { profileId: uuid(1) }), member(3)], { [uuid(1)]: { ...profile, avatar } }, { [uuid(2)]: 4 })
    if (poster.kind !== 'squad') throw new Error('not a team')
    expect(poster.members.map((each) => [each.id, each.finished])).toEqual([[uuid(3), 0], [uuid(2), 4]])
    expect(poster.members.map((each) => each.face)).toEqual([{ id: uuid(3), avatar: undefined }, { id: uuid(1), avatar }])
    const shown = html(poster)
    expect(shown).toContain('一起完成 4 件工作')
    expect(shown).not.toContain('secret')
  })

  it.each([1, 2, 3, 4, 6, 8, 13, 30])('keeps the faces of %i members inside the picture, the leader in front', (count) => {
    const seats = groupSeats(people(count))
    expect(seats).toHaveLength(Math.min(count, 13))
    expect(seats.at(-1)?.member.id).toBe(uuid(0))
    expect(new Set(seats.map((seat) => seat.member.id)).size).toBe(seats.length)
    for (const { x, size, bottom } of seats) {
      // A drawing leaves some room around its face, which may pass the edge.
      expect(x - size / 2).toBeGreaterThanOrEqual(-size * 0.12)
      expect(x + size / 2).toBeLessThanOrEqual(540 + size * 0.12)
      expect(bottom + size).toBeLessThanOrEqual(380)
    }
  })

  it('draws every tool\'s logo from the poster itself, as a file would be missing from the picture', () => {
    const members = AgentKind.options.map((agent, n): PosterMember => ({ id: uuid(n), name: agent, run: { agent, modelProvider: null, model: null }, face: { id: uuid(n) }, finished: 0 }))
    for (const each of members) {
      const shown = html({ kind: 'squad', name: '小队', description: '', members: [each] })
      expect(shown, each.name).toContain('class="agent-mark')
      for (const [, href] of shown.matchAll(/(?:href|src)="([^"]*)"/g)) expect(href, each.name).toMatch(/^data:/)
    }
  })

  it('counts the members its list has no room for', () => {
    expect(listedMembers(people(8))).toMatchObject({ rest: 0 })
    const { listed, rest } = listedMembers(people(12))
    expect([listed.length, rest]).toEqual([7, 5])
  })
})

it('carries over every variable its sheet reads', () => {
  const sheet = readFileSync(new URL('./components/poster.css', import.meta.url), 'utf8')
  const read = new Set([...sheet.matchAll(/var\((--[\w-]+)/g)].map((match) => match[1]))
  for (const own of ['--tint', '--tint-ground', '--floor', '--words']) read.delete(own)
  expect([...read].sort()).toEqual([...POSTER_VARIABLES].sort())
})
