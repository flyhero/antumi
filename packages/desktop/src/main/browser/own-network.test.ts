import { afterEach, describe, expect, it, vi } from 'vitest'
import { inOwnNetwork, isPageAddress, NearNames, refusedFromElsewhere } from './own-network'

const nameIn = (url: string) => new URL(url).hostname

describe('inOwnNetwork', () => {
  it('knows this computer and its network in every spelling of a literal address', () => {
    for (const url of [
      'http://localhost/', 'http://LOCALHOST./', 'http://app.localhost/', 'http://site.test/', 'http://127.0.0.1/', 'http://127.8.9.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://127.1/', 'http://0.0.0.0/', 'http://0/', 'http://127.0.0.1./',
      'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://100.64.0.1/', 'http://100.127.255.255/', 'http://1681915905/',
      'http://[::1]/', 'http://[::]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:192.168.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:100.100.1.1]/', 'http://[::127.0.0.1]/', 'http://[64:ff9b::10.0.0.1]/', 'http://[fec0::1]/'
    ]) expect(inOwnNetwork(nameIn(url)), url).toBe(true)
  })

  it('takes nothing else for it', () => {
    for (const url of ['https://example.com/', 'http://8.8.8.8/', 'http://172.32.0.1/', 'http://172.15.0.1/', 'http://192.169.0.1/', 'http://11.0.0.1/', 'http://[2606:4700::1111]/', 'http://10.example.com/', 'http://localhost.example.com/', 'http://[::ffff:8.8.8.8]/', 'http://100.63.255.255/', 'http://100.128.0.0/', 'http://[64:ff9b::8.8.8.8]/', 'http://198.18.0.7/']) {
      expect(inOwnNetwork(nameIn(url)), url).toBe(false)
    }
  })
})

it('keeps files of this computer, too, from a tab of another machine', () => {
  expect(refusedFromElsewhere('file:///etc/hosts')).toBe(true)
  expect(refusedFromElsewhere('http://localhost:3000/')).toBe(true)
  expect(refusedFromElsewhere('https://forum.example/login')).toBe(false)
  expect(refusedFromElsewhere('about:blank')).toBe(false)
})

describe('NearNames', () => {
  const resolver = (...addresses: string[]) => ({ resolveHost: vi.fn(async (_host: string) => ({ endpoints: addresses.map((address) => ({ address })) })) })
  afterEach(() => { vi.useRealTimers() })

  it.each([
    [['127.0.0.1'], true], [['::1'], true], [['fe80::1%lo0'], true], [['100.100.1.1'], true], [['::ffff:10.0.0.1'], true],
    [['93.184.216.34', '192.168.1.2'], true], [['93.184.216.34', '2606:4700::1111'], false], [['198.18.0.7'], false], [[], false]
  ])('goes by every address a name resolves to: %j', async (addresses, near) => {
    expect(await new NearNames().leadsHere('https://localtest.me:8443/a', resolver(...addresses))).toBe(near)
  })

  it('asks once for a while, however many ask at once, and anew after', async () => {
    vi.useFakeTimers()
    const names = new NearNames()
    const asked = resolver('127.0.0.1')
    await Promise.all(['https://localtest.me/a', 'http://LOCALTEST.me:81/b'].map((url) => names.leadsHere(url, asked)))
    expect(asked.resolveHost).toHaveBeenCalledExactlyOnceWith('localtest.me')
    vi.advanceTimersByTime(10_000)
    await names.leadsHere('https://localtest.me/', asked)
    expect(asked.resolveHost).toHaveBeenCalledTimes(2)
  })

  it('asks nothing of a literal address, and lets a name through that has none here, unkept', async () => {
    const names = new NearNames()
    const asked = resolver('127.0.0.1')
    for (const url of ['http://8.8.8.8/', 'http://[2606:4700::1111]/']) expect(await names.leadsHere(url, asked), url).toBe(false)
    expect(asked.resolveHost).not.toHaveBeenCalled()
    asked.resolveHost.mockRejectedValueOnce(new Error('net::ERR_NAME_NOT_RESOLVED'))
    expect(await names.leadsHere('https://localtest.me/', asked)).toBe(false)
    expect(await names.leadsHere('https://localtest.me/', asked)).toBe(true)
  })
})

describe('isPageAddress', () => {
  it('is the web, and what a page makes for itself', () => {
    for (const url of ['http://localhost:3000/', 'https://example.com/a', 'about:blank', 'about:blank#a', 'about:srcdoc', 'data:text/html,hi', 'blob:https://example.com/1']) expect(isPageAddress(url), url).toBe(true)
  })

  it('is nothing of this computer\'s, whichever scheme names it', () => {
    for (const url of ['file:///etc/hosts', 'FILE:///etc/hosts', 'file://server/share', 'chrome://version', 'devtools://devtools/a', 'view-source:file:///etc/hosts', 'view-source:https://example.com/', 'javascript:alert(1)', 'about:gpu', 'filesystem:https://a/b', 'antumi-preview://local/etc/hosts', 'ftp://a/b', 'not a url']) expect(isPageAddress(url), url).toBe(false)
  })
})
