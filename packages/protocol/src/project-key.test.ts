import { describe, expect, it } from 'vitest'
import { projectKey } from './project-key'

const keyOf = (url: string) => projectKey([{ name: 'origin', url }])

describe('projectKey', () => {
  it.each([
    'git@github.com:owner/repo.git',
    'git@github.com:owner/repo',
    'github.com:owner/repo.git',
    'git@github.com:/owner/repo.git',
    'ssh://git@github.com/owner/repo',
    'ssh://git@github.com:22/owner/repo.git',
    'git+ssh://git@github.com/owner/repo.git',
    'git://github.com/owner/repo.git',
    'https://github.com/owner/repo.git',
    'https://github.com/owner/repo',
    'https://github.com/owner/repo/',
    'https://github.com/owner/repo.git//',
    'https://github.com//owner/repo',
    'https://github.com:443/owner/repo',
    'https://github.com:/owner/repo',
    'http://github.com:80/owner/repo',
    'https://user@github.com/owner/repo',
    'https://user:token@github.com/owner/repo',
    'https://user:p@ss@github.com/owner/repo',
    'HTTPS://GitHub.COM/owner/repo.git',
    '  https://github.com/owner/repo.git\n'
  ])('names one repository however its address is written: %s', (url) => {
    expect(keyOf(url)).toBe('github.com/owner/repo')
  })

  it('prefers origin, then upstream, then the first by name, whatever their order', () => {
    const origin = { name: 'origin', url: 'git@github.com:me/repo.git' }
    const upstream = { name: 'upstream', url: 'https://github.com/owner/repo' }
    const other = { name: 'backup', url: 'https://gitlab.com/me/repo' }
    const work = { name: 'work', url: 'https://gitlab.com/work/repo' }
    expect(projectKey([other, upstream, origin])).toBe('github.com/me/repo')
    expect(projectKey([other, upstream])).toBe('github.com/owner/repo')
    expect(projectKey([work, other])).toBe('gitlab.com/me/repo')
    expect(projectKey([other, work])).toBe('gitlab.com/me/repo')
    expect(projectKey([])).toBeUndefined()
  })

  it('does not name another remote\'s repository when the preferred one is local', () => {
    const upstream = { name: 'upstream', url: 'https://github.com/owner/repo' }
    expect(projectKey([{ name: 'origin', url: '/srv/git/repo.git' }, upstream])).toBeUndefined()
    expect(projectKey([{ name: 'a', url: '../repo.git' }, { name: 'b', url: upstream.url }])).toBeUndefined()
  })

  it('takes the first address of a remote with several', () => {
    expect(projectKey([{ name: 'all', url: 'git@github.com:me/repo' }, { name: 'all', url: 'git@gitlab.com:me/repo' }])).toBe('github.com/me/repo')
  })

  it('keeps the case of the path', () => {
    expect(keyOf('https://GitLab.com/Group/Sub/Repo.git')).toBe('gitlab.com/Group/Sub/Repo')
  })

  it('takes off one .git, and only at the end', () => {
    expect(keyOf('https://github.com/owner/repo.github.io')).toBe('github.com/owner/repo.github.io')
    expect(keyOf('https://github.com/owner/repo.git.git')).toBe('github.com/owner/repo.git')
    expect(keyOf('ssh://host.lan/srv/repo/.git')).toBe('host.lan/srv/repo')
  })

  it('keeps a port that is not the scheme\'s own', () => {
    expect(keyOf('ssh://git@git.example.com:2222/owner/repo.git')).toBe('git.example.com:2222/owner/repo')
    expect(keyOf('https://git.example.com:8443/owner/repo.git')).toBe('git.example.com:8443/owner/repo')
    expect(keyOf('https://git.example.com:22/owner/repo.git')).toBe('git.example.com:22/owner/repo')
  })

  it('reads IPv6 hosts', () => {
    expect(keyOf('ssh://git@[2001:DB8::1]:2222/owner/repo.git')).toBe('[2001:db8::1]:2222/owner/repo')
    expect(keyOf('git@[2001:db8::1]:owner/repo.git')).toBe('[2001:db8::1]/owner/repo')
  })

  it.each([
    '', '/srv/git/repo.git', './repo', '../repo.git', 'repo', '~/repo', './odd:name', '/srv/odd:name',
    'C:\\work\\repo', 'C:/work/repo', '\\\\server\\share\\repo',
    'file:///srv/git/repo.git', 'file://server/share/repo.git', 'FILE:///srv/repo'
  ])('gives none to a remote on this machine: %j', (url) => {
    expect(keyOf(url)).toBeUndefined()
  })

  // Each machine's own server, so the same address is not the same repository.
  it.each(['http://localhost:3000/me/repo', 'ssh://git@127.0.0.1:2222/me/repo', 'git@localhost:me/repo', 'http://[::1]/me/repo'])('gives none to a server on this machine: %s', (url) => {
    expect(keyOf(url)).toBeUndefined()
  })

  it.each(['https://github.com', 'https://github.com/', 'https://github.com/.git', 'https:///owner/repo', 'https://github.com:port/owner/repo', 'ext::ssh host repo', 'codecommit::eu-west-1://repo', 's3://bucket/repo', 'git@github.com:'])('gives none to what names no repository on a server: %s', (url) => {
    expect(keyOf(url)).toBeUndefined()
  })

  it.each([
    'https://user:SECRET@github.com/owner/repo.git',
    'https://SECRET@github.com/owner/repo.git',
    'https://SECRET:x-oauth-basic@github.com/owner/repo.git',
    'https://user:SECRET@part@github.com/owner/repo.git',
    'https://user:SECRET%40x@github.com/owner/repo.git',
    'https://user:12/SECRET@github.com/owner/repo.git',
    'https://user:SECRET/@github.com/owner/repo.git',
    'https://SECRET/x@github.com/owner/repo.git',
    'user:SECRET@github.com:owner/repo.git',
    'ssh://user:SECRET@github.com/owner/repo.git',
    'https://github.com/owner/repo.git?token=SECRET',
    'https://github.com/owner/repo.git#SECRET',
    'https://user:SECRET@github.com',
    'https://user:SECRET@/owner/repo'
  ])('never carries a login: %s', (url) => {
    expect(keyOf(url) ?? '').not.toMatch(/SECRET/i)
  })
})
