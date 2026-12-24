import { describe, expect, it } from 'vitest'
import { MOBILE_METHODS } from './mobile-access'
import { CORE_FEATURES, rpcSchemas } from './rpc'
import { activatedSkillNames, skillNameConflicts, skillRepositoryUrl, SkillRepo, type SkillActivation } from './skills'

const repo = (id: string, activation?: SkillActivation) => SkillRepo.parse({ id, url: `https://github.com/team/${id}`, commit: 'a'.repeat(40), previousCommit: null, installedAt: 0, updatedAt: 0, plugin: null, skills: [{ name: 'review', description: 'Reviews code', dir: 'skills/review', problem: null }], activation })

describe('skill identity and activation', () => {
  it('unifies GitHub clone URL spellings without changing other servers', () => {
    expect(skillRepositoryUrl('https://GitHub.com/CathrynLavery/Diagram-Design.GIT///')).toBe('https://github.com/cathrynlavery/diagram-design')
    expect(skillRepositoryUrl('https://example.com/Team/Skills.git/')).toBe('https://example.com/Team/Skills.git/')
    expect(skillRepositoryUrl('https://github.com/team/skills?ref=next')).toBe('https://github.com/team/skills?ref=next')
  })

  it('accepts old locks, preserves feature-provided skills, and lets explicit settings disable them', () => {
    const legacy = repo('legacy')
    expect(activatedSkillNames(legacy, [{ repo: 'legacy', skill: 'review' }])).toEqual(['review'])
    expect(activatedSkillNames({ ...legacy, activation: { mode: 'selected', skills: [], agents: null } }, [{ repo: 'legacy', skill: 'review' }])).toEqual([])
  })

  it('checks names only where agent scopes overlap', () => {
    const a = repo('a', { mode: 'all', skills: [], agents: ['claude'] })
    const b = repo('b', { mode: 'all', skills: [], agents: ['pi'] })
    expect(skillNameConflicts([a, b], ['claude', 'pi'])).toEqual([])
    expect(skillNameConflicts([a, { ...b, activation: { mode: 'all', skills: [], agents: null } }], ['claude', 'pi'])).toEqual([{ name: 'review', repos: ['a', 'b'], agent: 'claude' }])
  })

  it('keeps learned skill saving on desktop and keeps source optional for older clients and locks', () => {
    const methods = ['skills.summarizeConversation', 'skills.learnedContext', 'skills.readLearned', 'skills.saveLearned'] as const
    expect(CORE_FEATURES).toContain('skills-learned')
    for (const method of methods) {
      expect(method in rpcSchemas, method).toBe(true)
      expect(Object.hasOwn(MOBILE_METHODS, method), method).toBe(false)
    }
    expect(rpcSchemas['skills.saveLearned'].params.safeParse({ text: 'x' }).success).toBe(false)
    expect(rpcSchemas['skills.saveLearned'].params.safeParse({ text: 'x', conversationId: '11111111-1111-4111-8111-111111111111' }).success).toBe(true)
    const stored = repo('learned-notes', { mode: 'all', skills: ['review'], agents: null })
    expect(SkillRepo.parse(stored).source).toBeUndefined()
    expect(SkillRepo.parse({ ...stored, source: { kind: 'conversation', conversationId: '11111111-1111-4111-8111-111111111111' } }).source).toEqual({
      kind: 'conversation', conversationId: '11111111-1111-4111-8111-111111111111'
    })
    expect(SkillRepo.safeParse({ ...stored, source: { kind: 'conversation', conversationId: 'not-a-uuid' } }).success).toBe(false)
  })
})
