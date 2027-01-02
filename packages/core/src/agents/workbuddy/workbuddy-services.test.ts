import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CreditsAuth } from '../agent-adapter'
import { workbuddyServices } from './workbuddy-services'

// The balance read per account, served by a local stand-in that takes only the tokens it is told to: no account, no network to Tencent.
let server: Server | null = null
let asked = 0
async function serve(takes: ReadonlySet<string>): Promise<string> {
  asked = 0
  server = createServer((request, response) => {
    asked++
    const token = (request.headers.authorization ?? '').replace(/^Bearer /, '')
    if (token === 'forbidden') return void response.writeHead(403, { 'Content-Type': 'text/html' }).end('<html>403</html>')
    if (!takes.has(token)) return void response.writeHead(401, { 'Content-Type': 'text/html' }).end('<html>401 Authorization Required</html>')
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data: { Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: 100, CycleRemainCapacity: 40, CycleUsedCapacity: 60 }] } }))
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
afterEach(async () => { await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())); server = null })

function services(origin: string, renewed: string | null, token = 'old') {
  const state = { ended: false, signedIn: true }
  let auth: CreditsAuth = { origin, token, userId: 'u' }
  const accessRefused = vi.fn(async (_agent: string, _id: string, token: string) => { if (renewed && token === auth.token) auth = { ...auth, token: renewed } })
  const accounts = {
    homes: () => [{ agent: 'workbuddy' as const, id: 'a1', home: '/homes/a1', site: 'china', signedIn: state.signedIn }],
    list: () => ({ accounts: [], active: {}, autoSwitch: false, checkinAgents: [] }),
    creditsAuth: () => auth,
    renewCredits: async () => {},
    claimsCheckin: () => false,
    accessRefused,
    loginEnded: () => state.ended
  }
  const wb = workbuddyServices({ pluginStore: '/nowhere', accounts: () => accounts, balanceChanged: () => {} })
  return { wb, accessRefused, state }
}

describe('WorkBuddy balance per account', () => {
  it('has the account renew a sign-in whose token the service refused, and reads again on the new one', async () => {
    const { wb, accessRefused } = services(await serve(new Set(['new'])), 'new')
    expect(await wb.usage('/homes/a1')).toMatchObject({ signedIn: true, wallet: { balance: '40' } })
    expect(accessRefused).toHaveBeenCalledWith('workbuddy', 'a1', 'old')
  })

  it('has the account end the sign-in when the renewed token is refused too', async () => {
    const { wb, accessRefused } = services(await serve(new Set()), 'new')
    await expect(wb.usage('/homes/a1')).rejects.toMatchObject({ code: 'auth-expired' })
    expect(accessRefused).toHaveBeenNthCalledWith(1, 'workbuddy', 'a1', 'old')
    expect(accessRefused).toHaveBeenNthCalledWith(2, 'workbuddy', 'a1', 'new')
  })

  it('says the token was refused when there is no new one to read with', async () => {
    const { wb, accessRefused } = services(await serve(new Set()), null)
    await expect(wb.usage('/homes/a1')).rejects.toMatchObject({ code: 'auth-expired' })
    expect(accessRefused).toHaveBeenCalledTimes(1)
  })

  it('leaves a sign-in alone when the service forbids the read rather than refusing the token', async () => {
    const { wb, accessRefused } = services(await serve(new Set()), 'new', 'forbidden')
    await expect(wb.usage('/homes/a1')).rejects.toMatchObject({ code: 'auth-expired' })
    expect(accessRefused).not.toHaveBeenCalled()
  })

  it('asks nothing on a sign-in that has ended, until the user signs in again', async () => {
    const { wb, state } = services(await serve(new Set(['old'])), null)
    Object.assign(state, { ended: true, signedIn: false })
    expect(await wb.usage('/homes/a1')).toEqual({ signedIn: false })
    // One that still has its key is signed in, with no balance to show.
    state.signedIn = true
    expect(await wb.usage('/homes/a1')).toEqual({ signedIn: true, windows: [], plan: null })
    expect(asked).toBe(0)
    state.ended = false
    expect(await wb.usage('/homes/a1')).toMatchObject({ signedIn: true, wallet: { balance: '40' } })
    expect(asked).toBeGreaterThan(0)
  })
})
