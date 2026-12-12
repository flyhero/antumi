import { describe, expect, it } from 'vitest'
import { ALLOW_SITE_ALWAYS, type ChatDecision } from '@antumi/protocol'
import { TerminalSites } from './terminal-sites'

function setup(answer: () => ChatDecision | typeof ALLOW_SITE_ALWAYS | Promise<ChatDecision | typeof ALLOW_SITE_ALWAYS> = () => 'allow', waitMs = 20) {
  const allowed = new Set<string>()
  const asked: Array<{ conversationId: string; host: string; url: string }> = []
  const visited: Array<{ conversationId: string; url: string }> = []
  const gate = new TerminalSites(
    { allows: (host) => allowed.has(host), allow: (host) => { allowed.add(host) } },
    async (conversationId, host, url) => { asked.push({ conversationId, host, url }); return answer() },
    waitMs,
    (conversationId, url) => visited.push({ conversationId, url })
  )
  return { gate, allowed, asked, visited }
}

describe('the terminal site gate', () => {
  it('lets local commands and local sites through without asking', async () => {
    const { gate, asked } = setup()
    expect(await gate.permit('c', 'git status')).toBe('allow')
    expect(await gate.permit('c', 'curl http://localhost:3000/x')).toBe('allow')
    expect(asked).toEqual([])
  })

  it('asks for a new host, and once more when only this run was allowed', async () => {
    const { gate, asked } = setup(() => 'allow')
    expect(await gate.permit('c', 'curl https://docs.example/x')).toBe('allow')
    expect(await gate.permit('c', 'curl https://docs.example/y')).toBe('allow')
    expect(asked.map((each) => each.host)).toEqual(['docs.example', 'docs.example'])
  })

  it('remembers a host for the conversation, and a site allowed always for every conversation', async () => {
    const session = setup(() => 'allowForSession')
    expect(await session.gate.permit('c', 'curl https://docs.example/x')).toBe('allow')
    expect(await session.gate.permit('c', 'wget https://docs.example/y')).toBe('allow')
    expect(session.asked).toHaveLength(1)

    const always = setup(() => ALLOW_SITE_ALWAYS)
    expect(await always.gate.permit('c', 'curl https://docs.example/x')).toBe('allow')
    expect(await always.gate.permit('other', 'curl https://docs.example/y')).toBe('allow')
    expect(always.asked).toHaveLength(1)
    expect(always.allowed.has('docs.example')).toBe(true)
  })

  it('stops on a denial, and waits for an answer', async () => {
    expect(await setup(() => 'deny').gate.permit('c', 'curl https://docs.example/x')).toBe('denied')
    const pending = setup(() => new Promise<ChatDecision>(() => {}), 1)
    const answer = pending.gate.permit('c', 'curl https://docs.example/x')
    expect(await answer).toBe('awaiting')
  })

  it('asks the terminal card when a command cannot be read', async () => {
    const { gate, asked } = setup()
    expect(await gate.permit('c', 'curl --config urls.txt')).toBe('ask')
    expect(asked).toEqual([])
  })

  it('keeps an audit line for each site it lets a command reach, and none for a denial', async () => {
    const allowed = setup(() => 'allowForSession')
    expect(await allowed.gate.permit('c', 'curl https://docs.example/x')).toBe('allow')
    expect(allowed.visited).toEqual([{ conversationId: 'c', url: 'https://docs.example/' }])
    const denied = setup(() => 'deny')
    expect(await denied.gate.permit('c', 'curl https://docs.example/x')).toBe('denied')
    expect(denied.visited).toEqual([])
  })
})
