import { describe, expect, it } from 'vitest'
import type { HostKey } from './backend-location'
import { leavesPreviewHost, previewHost, previewOrigin } from './file-preview'

const HOSTS: readonly HostKey[] = [
  'local',
  'wsl:Ubuntu',
  'wsl:Ubuntu 24.04 (work)',
  'wsl:local',
  'ssh:local',
  'ssh:file',
  'ssh:box',
  'ssh:BOX',
  'ssh:dev@box.example.com',
  'ssh:dev@box:2222',
  'ssh:ssh://dev@box:22/',
  'ssh:dev@[fe80::1%en0]',
  'ssh:10.0.0.1',
  'ssh:a/../b?c#d',
  'ssh:%2e%2E',
  'ssh:..',
  'ssh:服务器@机房',
  `ssh:${'x'.repeat(255)}`
]

describe('the host of a preview URL', () => {
  it('comes back as it went in, whatever an ssh destination holds', () => {
    for (const host of HOSTS) {
      const origin = previewOrigin(host)
      expect(origin).toMatch(/^antumi-preview:\/\/[a-z0-9.]+$/)
      expect(origin.slice('antumi-preview://'.length).split('.').every((label) => label.length <= 63)).toBe(true)
      expect(previewHost(`${origin}/repo/%231.png?v=2`)).toBe(host)
    }
    expect(new Set(HOSTS.map(previewOrigin)).size).toBe(HOSTS.length)
  })

  it('reads the same once a browser has taken the URL as it does http', () => {
    for (const host of HOSTS) {
      const authority = previewOrigin(host).slice('antumi-preview://'.length)
      expect(new URL(`http://${authority}/`).hostname).toBe(authority)
    }
  })

  it('is never this machine for a key that names no host', () => {
    for (const host of ['ssh:-oProxyCommand=x', 'ssh:a b', 'ssh:'] as const) expect(previewHost(`${previewOrigin(host)}/a.png`)).toBeNull()
  })

  it('is none for anything else', () => {
    for (const url of [
      'antumi-preview://file/a.png',
      'antumi-preview://box/a.png',
      'antumi-preview://ssh/a.png',
      'antumi-preview://ssh.box/a.png',
      'antumi-preview://ssh.x/a.png',
      'antumi-preview://ssh.x6/a.png',
      'antumi-preview://ssh.x62.x6f/a.png',
      'antumi-preview://ssh.xff/a.png',
      'antumi-preview://ssh.x2d6f/a.png',
      'antumi-preview://local.x62/a.png',
      'antumi-preview://ftp.x62/a.png',
      'antumi-preview://local:80/a.png',
      'antumi-preview://me@local/a.png',
      'antumi-preview:///a.png',
      'https://local/a.png',
      'not a url'
    ]) expect(previewHost(url), url).toBeNull()
  })
})

it('keeps a page of one host from leading its frame to another', () => {
  const a = `${previewOrigin('ssh:a')}/page.html`
  expect(leavesPreviewHost(a, `${previewOrigin('ssh:a')}/next.html`)).toBe(false)
  expect(leavesPreviewHost(a, `${previewOrigin('ssh:b')}/page.html`)).toBe(true)
  expect(leavesPreviewHost(a, `${previewOrigin('local')}/etc/hosts`)).toBe(true)
  expect(leavesPreviewHost(a, 'antumi-preview://nowhere/x')).toBe(true)
  expect(leavesPreviewHost('about:blank', a)).toBe(false)
  expect(leavesPreviewHost('', a)).toBe(false)
})
