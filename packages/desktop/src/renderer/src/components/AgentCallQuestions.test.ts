import { readFileSync } from 'node:fs'
import { generate, parse, walk } from 'css-tree'
import { createElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import { CallerQuestion, createRpcClient, type RpcConnection } from '@antumi/protocol'
import { useWindow } from '../window-store'
import { AgentCallQuestions } from './AgentCallQuestions'
import { testCore, renderToStaticMarkup } from '../test-host'

vi.hoisted(() => {
  vi.stubGlobal('window', { antumi: undefined, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('navigator', { userAgent: 'Mac', platform: 'MacIntel' })
})
vi.mock('zustand', async (importOriginal) => {
  const zustand = await importOriginal<typeof import('zustand')>()
  return { ...zustand, create: <T>() => (initializer: StateCreator<T>) => {
    const store = zustand.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const asking = { id: '33333333-3333-4333-8333-333333333333', parentId: '11111111-1111-4111-8111-111111111111', state: 'awaiting', attempt: 1,
  questions: [CallerQuestion.parse({ id: '22222222-2222-4222-8222-222222222222', attempt: 1, text: '审阅报告最多写几条？', options: ['3 条', '5 条'], askedAt: 1 })] }

beforeEach(() => {
  testCore.setState(testCore.getInitialState(), true)
  useWindow.setState(useWindow.getInitialState(), true)
  const client = createRpcClient(() => {})
  const rpc: RpcConnection = { ...client, features: ['agent-call-questions'], close() {}, closed: new Promise(() => {}) }
  testCore.setState({ rpc })
})

describe('an open question of a member', () => {
  it('bounds the dock without clipping the last answer or the current question', () => {
    const sheet = parse(readFileSync(new URL('./agent-call-questions.css', import.meta.url), 'utf8'))
    const rules = new Map<string, Record<string, string>>()
    walk(sheet, {
      visit: 'Rule',
      enter(rule) {
        const properties: Record<string, string> = {}
        walk(rule.block, {
          visit: 'Declaration',
          enter(decl) { properties[decl.property] = generate(decl.value) }
        })
        rules.set(generate(rule.prelude), properties)
      }
    })
    expect(rules.get('.agent-requests>.agent-call-questions')?.['max-height']).toContain('dvh')
    expect(rules.get('.agent-requests .agent-call-question-list')).toMatchObject({
      'max-height': expect.stringContaining('dvh'), 'overflow-y': 'auto'
    })
    expect(rules.get('.agent-requests .agent-call-question[data-open]')?.['overflow-y']).toBe('auto')
    expect(rules.get('.agent-call-questions')).not.toHaveProperty('max-height')
  })

  it('has one control named 回答, the one that sends, beside its question, options and answer box', () => {
    const html = renderToStaticMarkup(createElement(AgentCallQuestions, { call: asking, name: '审阅员' }))
    for (const text of ['审阅员 在问', '审阅报告最多写几条？', '3 条', '5 条', '<textarea']) expect(html).toContain(text)
    // The answer box is labelled for a screen reader, but not with the sending button's name.
    expect(html.match(/>回答</g)).toHaveLength(1)
    expect(html.match(/type="submit"/g)).toHaveLength(1)
    expect(html).toContain('回答的内容')
  })
})
