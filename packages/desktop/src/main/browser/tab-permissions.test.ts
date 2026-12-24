import { describe, expect, it, vi } from 'vitest'
import type { Session, WebContents } from 'electron'
import { askingInUserTabs, askingOnce, guardTabPermissions, permissionRequest, type TabPermissionRequest } from './tab-permissions'

const PAGE = 'https://a.test/page'
const page = { getURL: () => PAGE } as WebContents
const main = (more: object = {}) => ({ isMainFrame: true, requestingUrl: PAGE, ...more })
const frame = { isMainFrame: false, requestingUrl: 'https://b.test/' }

describe('permissionRequest', () => {
  it('names the site, and what else the answer is for', () => {
    expect(permissionRequest('geolocation', main(), PAGE)).toEqual({ origin: 'https://a.test', permission: 'geolocation', detail: null })
    expect(permissionRequest('openExternal', main({ externalURL: 'app://join' }), PAGE)?.detail).toBe('app://join')
    expect(permissionRequest('fileSystem', main({ filePath: '/tmp/a.txt' }), PAGE)?.detail).toBe('/tmp/a.txt')
    expect(permissionRequest('media', main({ mediaTypes: ['video', 'audio'] }), PAGE)?.detail).toBe('audio, video')
  })

  it('asks for a frame only about another app and its own cookies, with the site it is in', () => {
    expect(permissionRequest('openExternal', { ...frame, externalURL: 'app://join' }, PAGE)).toEqual({ origin: 'https://b.test', permission: 'openExternal', detail: 'app://join' })
    expect(permissionRequest('storage-access', frame, PAGE)).toEqual({ origin: 'https://b.test', permission: 'storage-access', detail: 'https://a.test' })
    expect(permissionRequest('geolocation', frame, PAGE)).toBeNull()
  })

  it('never asks about a device Chrome has a picker for, the screen, or a page with no site', () => {
    for (const permission of ['hid', 'serial', 'usb', 'midiSysex', 'unknown']) expect(permissionRequest(permission, main(), PAGE), permission).toBeNull()
    expect(permissionRequest('media', main({ mediaTypes: [] }), PAGE)).toBeNull()
    for (const requestingUrl of ['', 'data:text/html,x', 'file:///tmp/a.html']) expect(permissionRequest('geolocation', main({ requestingUrl }), PAGE), requestingUrl).toBeNull()
  })
})

describe('askingOnce', () => {
  const request = (detail: string | null, origin = 'https://a.test'): TabPermissionRequest => ({ origin, permission: 'openExternal', detail })

  it('asks once for the same request in a tab, and again for another app or another tab', async () => {
    const ask = vi.fn(async (_contents: WebContents, { detail }: TabPermissionRequest) => detail === 'app://a')
    const once = askingOnce(ask)
    const tab = {}
    expect(await Promise.all([once(tab, page, request('app://a')), once(tab, page, request('app://a'))])).toEqual([true, true])
    expect(await once(tab, page, request('app://b'))).toBe(false)
    expect(ask).toHaveBeenCalledTimes(2)
    await once({}, page, request('app://a'))
    expect(ask).toHaveBeenCalledTimes(3)
  })

  it('shows one question at a time and a few a minute, whichever site asks', async () => {
    let time = 0
    const answers: ((allowed: boolean) => void)[] = []
    const once = askingOnce(() => new Promise((resolve) => answers.push(resolve)), () => time)
    const tab = {}
    const asked = [1, 2, 3, 4].map((n) => once(tab, page, request(null, `https://s${n}.test`)))
    expect(await asked[3]).toBe(false)
    expect(answers).toHaveLength(1)
    for (const n of [0, 1, 2]) {
      await vi.waitFor(() => expect(answers).toHaveLength(n + 1))
      answers[n]?.(true)
      expect(await asked[n]).toBe(true)
    }
    expect(await once(tab, page, request(null, 'https://s4.test'))).toBe(false)
    time = 60_000
    void once(tab, page, request(null, 'https://s4.test'))
    await vi.waitFor(() => expect(answers).toHaveLength(4))
  })

  it('takes a question that failed as a no', async () => {
    expect(await askingOnce(() => Promise.reject(new Error('no window')))({}, page, request(null))).toBe(false)
  })
})

describe('askingInUserTabs', () => {
  const request: TabPermissionRequest = { origin: 'https://a.test', permission: 'geolocation', detail: null }

  it("asks only in the user's own tab while no agent has it", async () => {
    const ask = vi.fn(async () => true)
    const inTab = (tab: { userOwned: boolean; conversationId: string | null } | null) => askingInUserTabs(ask, () => tab)(page, request)
    expect(await inTab({ userOwned: false, conversationId: 'c1' })).toBe(false)
    expect(await inTab({ userOwned: true, conversationId: 'c1' })).toBe(false)
    expect(await inTab(null)).toBe(false)
    expect(ask).not.toHaveBeenCalled()
    expect(await inTab({ userOwned: true, conversationId: null })).toBe(true)
  })

  it('refuses when the tab was shared while the question was open', async () => {
    const tab: { userOwned: boolean; conversationId: string | null } = { userOwned: true, conversationId: null }
    const asked = askingInUserTabs(async () => { tab.conversationId = 'c1'; return true }, () => tab)
    expect(await asked(page, request)).toBe(false)
  })
})

describe('guardTabPermissions', () => {
  type Handler = NonNullable<Parameters<Session['setPermissionRequestHandler']>[0]>
  type Check = NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]>
  const guarded = (ask: () => Promise<boolean>) => {
    let handler: Handler | null = null
    let check: Check | null = null
    const session = { setPermissionRequestHandler: (each: Handler | null) => { handler = each }, setPermissionCheckHandler: (each: Check | null) => { check = each } }
    guardTabPermissions(session, ask)
    return {
      request: (permission: Parameters<Handler>[1], details: Parameters<Handler>[3]) => new Promise<boolean>((resolve) => handler?.(page, permission, resolve, details)),
      check: (permission: Parameters<Check>[1], isMainFrame: boolean, origin = 'https://a.test/') => check?.(page, permission, origin, { isMainFrame })
    }
  }

  it('gives what Chrome gives unasked, asks about the rest, and refuses what it cannot ask', async () => {
    const ask = vi.fn(async () => true)
    const { request, check } = guarded(ask)
    for (const permission of ['fullscreen', 'clipboard-sanitized-write', 'pointerLock'] as const) {
      expect([await request(permission, main()), await request(permission, frame)], permission).toEqual([true, true])
    }
    expect(await request('hid', main())).toBe(false)
    expect(await request('geolocation', frame)).toBe(false)
    expect(ask).not.toHaveBeenCalled()
    expect(await request('geolocation', main())).toBe(true)
    expect(ask).toHaveBeenCalledTimes(1)
    expect([check('fullscreen', true), check('fullscreen', false), check('notifications', true)]).toEqual([true, true, false])
  })

  it('reads as granted to the site the user allowed, and only then', async () => {
    let answer = false
    const { request, check } = guarded(async () => answer)
    await request('geolocation', main())
    expect(check('geolocation', true)).toBe(false)
    answer = true
    await request('geolocation', main())
    expect([check('geolocation', true), check('geolocation', true, 'https://b.test/')]).toEqual([true, false])
  })
})
