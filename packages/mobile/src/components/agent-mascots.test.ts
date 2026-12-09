import { describe, expect, it } from 'vitest'
import * as desktop from '../../../desktop/src/renderer/src/components/agent-mascots'
import { MASCOTS, PALETTE, agentAvatar, agentAvatarXml } from './agent-mascots'

const desktopXml = (id: string, avatar?: { mascot: string; color: string }) =>
  decodeURIComponent(desktop.agentAvatarUri(id, avatar).replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))

const ids = ['2f1d3c4b-5a69-4788-9a1b-0c2d3e4f5a6b', '0d6a7f1e-1111-4222-8333-944455556666', 'a0000000-0000-4000-8000-000000000001']

// The phone draws the same faces as the desktop: a copy, held to the original here.
describe('agent mascots', () => {
  it('has the desktop’s mascots and colours', () => {
    expect(MASCOTS.map((each) => each.id)).toEqual(desktop.MASCOTS.map((each) => each.id))
    expect(PALETTE).toEqual(desktop.PALETTE)
  })

  it('draws every face as the desktop does', () => {
    for (const mascot of MASCOTS) {
      for (const colour of PALETTE) {
        const avatar = { mascot: mascot.id, color: colour.id }
        expect(agentAvatarXml(ids[0]!, avatar)).toBe(desktopXml(ids[0]!, avatar))
      }
    }
  })

  it('derives the same face from an id with none set', () => {
    for (const id of ids) {
      expect(agentAvatar(id)).toEqual(desktop.agentAvatar(id))
      expect(agentAvatarXml(id)).toBe(desktopXml(id))
    }
  })

  it('falls back to the derived face for a mascot or colour it does not know', () => {
    for (const avatar of [{ mascot: 'unicorn', color: 'coral' }, { mascot: 'mochi', color: 'plaid' }]) {
      expect(agentAvatarXml(ids[1]!, avatar)).toBe(agentAvatarXml(ids[1]!))
      expect(agentAvatarXml(ids[1]!, avatar)).toBe(desktopXml(ids[1]!, avatar))
    }
  })
})
