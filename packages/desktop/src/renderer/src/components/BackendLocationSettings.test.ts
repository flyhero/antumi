import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StateCreator } from 'zustand'
import type { BackendProblem, ConnectedHost, HostKey, HostPlaces } from '../../../shared/backend-location'
import { useBackendLocation } from '../backend-location-state'
import { setLocale } from '../i18n'
import { useNewWorkHosts } from '../new-work-host'
import { useWindow } from '../window-store'
import { BackendLocationMenu } from './BackendLocationMenu'
import { BackendLocationOverlay, waitingFor } from './BackendLocationOverlay'
import { BackendLocationSettings, changeProblem, sshDestination } from './BackendLocationSettings'
import { renderToStaticMarkup } from '../test-host'

vi.mock('zustand', async (original) => {
  const actual = await original<typeof import('zustand')>()
  return { ...actual, create: <T>() => (initializer: StateCreator<T>) => {
    const store = actual.create(initializer)
    return Object.assign((selector: (state: T) => unknown) => selector(store.getState()), store)
  } }
})

const OFF = { name: null, on: false, state: 'off' as const, problem: null, access: null, version: null, newer: false, mismatch: null, distro: null }
const LOCAL: ConnectedHost = { ...OFF, key: 'local', location: { kind: 'local' }, on: true, state: 'up', version: '1.0.0' }
const BOX: ConnectedHost = { ...OFF, key: 'ssh:dev@box', location: { kind: 'ssh', host: 'dev@box' } }
const UBUNTU: ConnectedHost = { ...OFF, key: 'wsl:Ubuntu', location: { kind: 'wsl', distro: 'Ubuntu' }, distro: { version: 2, isDefault: true } }
const LEGACY: ConnectedHost = { ...OFF, key: 'wsl:Legacy', location: { kind: 'wsl', distro: 'Legacy' }, distro: { version: 1, isDefault: false } }
const MAC: HostPlaces = { ssh: true, wsl: 'no' }
const WINDOWS: HostPlaces = { ssh: false, wsl: 'listed' }
const up = (host: ConnectedHost, patch: Partial<ConnectedHost> = {}): ConnectedHost => ({ ...host, on: true, state: 'up', ...patch })
const failed = (host: ConnectedHost, problem: BackendProblem): ConnectedHost => up(host, { state: 'failed', problem })

const settings = (hosts: ConnectedHost[], places: HostPlaces | null = MAC, open: HostKey | null = null) => {
  useBackendLocation.setState({ hosts, places, open })
  return renderToStaticMarkup(createElement(BackendLocationSettings))
}
// One host's row, up to the next one's.
const row = (html: string, label: string) => {
  const found = html.split('<div class="agent-item"').find((part) => part.includes(`>${label}</span>`))
  if (!found) throw new Error(`${label} has no row`)
  return found
}
const toggle = (html: string) => /<input[^>]*role="switch"[^>]*>/.exec(html)?.[0] ?? ''

beforeEach(() => { useBackendLocation.setState(useBackendLocation.getInitialState(), true) })
afterEach(() => {
  vi.unstubAllGlobals()
  setLocale('zh-CN')
})

describe('the list of hosts', () => {
  it('says what a distro needs and what a server needs apart, and only where each can be connected', () => {
    const requirements = (html: string) => /<div class="backend-location-requirements">(.*?)<\/div>/.exec(html)?.[1] ?? ''
    const mac = requirements(settings([LOCAL]))
    expect(mac.match(/<p /g)).toHaveLength(1)
    expect(mac).not.toContain('WSL')
    const both = requirements(settings([LOCAL, UBUNTU], { ssh: true, wsl: 'listed' }))
    expect(both.match(/<p /g)).toHaveLength(2)
    expect(both.indexOf('WSL 发行版里')).toBeLessThan(both.indexOf('服务器需要'))
  })

  it('draws a distro apart from a server', () => {
    const html = settings([LOCAL, UBUNTU, BOX], { ssh: true, wsl: 'listed' })
    const icon = (label: string) => /<span class="agent-row-icon"[^>]*>(.*?)<\/span>/.exec(row(html, label))?.[1]
    expect(icon('WSL 里的 Ubuntu')).not.toBe(icon('服务器 dev@box'))
    expect(icon('WSL 里的 Ubuntu')).not.toBe(icon('本机'))
  })

  it('is not there where the app can connect nowhere else', () => {
    expect(settings([], null)).toBe('')
    expect(settings([LOCAL], { ssh: false, wsl: 'no' })).toBe('')
  })

  it('has a row for each, with its state in words and its switch', () => {
    const html = settings([LOCAL, up(BOX, { name: '生产机', version: '1.2.0' }), { ...BOX, key: 'ssh:b', location: { kind: 'ssh', host: 'b' } }])
    expect(row(html, '本机')).toContain('已连接')
    const box = row(html, '生产机')
    expect(box).toContain('dev@box')
    expect(box).toContain('1.2.0')
    expect(toggle(box)).toContain('checked')
    const other = row(html, '服务器 b')
    expect(other).toContain('未连接')
    expect(toggle(other)).not.toContain('checked')
    expect(html).toContain('连接新的服务器')
    expect(html).not.toContain('重启')
  })

  it.each([['starting', '连接中'], ['up', '已连接'], ['interrupted', '连接中断'], ['failed', '起不来'], ['off', '未连接']] as const)('says %s as %s', (state, text) => {
    expect(row(settings([LOCAL, { ...BOX, on: state !== 'off', state }]), '服务器 dev@box')).toContain(text)
  })

  it('says one is the same computer as another, by its name, with its switch still there', () => {
    const box = row(settings([up(BOX, { name: '生产机' }), up({ ...BOX, key: 'ssh:b', location: { kind: 'ssh', host: 'b' } }, { state: 'off', sameAs: BOX.key })]), '服务器 b')
    expect(box).toContain('和「生产机」是同一台电脑')
    expect(box).toContain('host-id')
    expect(toggle(box)).toContain('checked')
    expect(toggle(box)).not.toContain('disabled')
  })

  it('says why one that is connected has no browser', () => {
    const box = row(settings([LOCAL, up(BOX, { browserProblem: 'listen EMFILE' })], MAC, BOX.key), '服务器 dev@box')
    expect(box).toContain('内置浏览器不可用')
    expect(box).toContain('listen EMFILE')
  })

  it('says one that cannot talk to this app needs updating, and which side', () => {
    const html = settings([LOCAL, up(BOX, { mismatch: 'app' })], MAC, BOX.key)
    expect(row(html, '服务器 dev@box')).toContain('需要更新')
    expect(html).toContain('更新这台电脑上的 Antumi')
    expect(settings([LOCAL, up(BOX, { mismatch: 'backend' })], MAC, BOX.key)).toContain('那边的后端是旧版本')
  })

  it('holds the last one on in place, saying why', () => {
    const only = toggle(row(settings([LOCAL, BOX]), '本机'))
    expect(only).toContain('disabled')
    expect(row(settings([LOCAL, BOX]), '本机')).toContain('至少要连着一台电脑')
    expect(toggle(row(settings([LOCAL, up(BOX)]), '本机'))).not.toContain('disabled')
    // Removing it would leave none on as well.
    const box = settings([{ ...LOCAL, on: false, state: 'off' }, up(BOX)], MAC, BOX.key)
    expect(/<button[^>]*disabled[^>]*>移除服务器/.test(box)).toBe(true)
  })

  it('lists the distros, WSL 1 out of reach', () => {
    const html = settings([LOCAL, UBUNTU, LEGACY], WINDOWS)
    expect(row(html, 'WSL 里的 Ubuntu')).toContain('默认发行版')
    expect(toggle(row(html, 'WSL 里的 Ubuntu'))).not.toContain('disabled')
    expect(row(html, 'WSL 里的 Legacy')).toContain('WSL 1，要转成 WSL 2 才能连接')
    expect(toggle(row(html, 'WSL 里的 Legacy'))).toContain('disabled')
    expect(html).not.toContain('连接新的服务器')
  })

  it('says a distro is gone only where wsl.exe has said which there are', () => {
    const gone = up(UBUNTU, { distro: null, state: 'starting' })
    expect(row(settings([LOCAL, gone], WINDOWS), 'WSL 里的 Ubuntu')).toContain('找不到这个发行版')
    const unlisted = settings([LOCAL, gone], { ssh: false, wsl: 'unlisted' })
    expect(unlisted).not.toContain('找不到这个发行版')
    expect(unlisted).toContain('没能从 wsl.exe 读到发行版列表。')
    expect(settings([LOCAL], WINDOWS)).toContain('<code>wsl --install</code>')
  })
})

describe('where new things start', () => {
  it('is asked only with several hosts on, and is automatic until settled', () => {
    expect(settings([LOCAL, BOX])).not.toContain('新建默认在')
    expect(settings([LOCAL, up(BOX)])).toContain('aria-label="新建默认在：自动"')
  })

  it('names the one settled on, connected or not', () => {
    useNewWorkHosts.setState({ settled: { key: BOX.key }, last: null })
    expect(settings([LOCAL, up(BOX, { state: 'interrupted' })])).toContain('aria-label="新建默认在：box · 连接中断"')
    useNewWorkHosts.setState({ settled: null })
  })
})

describe('the details of a host', () => {
  it('open by themselves for one that did not start, with a way to try again', () => {
    const html = settings([LOCAL, failed(BOX, { kind: 'ssh-unreachable', detail: 'no route' })])
    expect(row(html, '服务器 dev@box')).toContain('data-open="true"')
    expect(html).toContain('role="alert"')
    expect(html).toContain('>重试</button>')
    expect(settings([LOCAL, failed(UBUNTU, { kind: 'arch', arch: 'arm64' })], WINDOWS)).not.toContain('>重试</button>')
    expect(settings([up(BOX), failed(LOCAL, { kind: 'start', detail: 'exited with 1' })])).toContain('本机的后端没能启动。')
  })

  it('are closed for the others until asked for', () => {
    expect(settings([LOCAL, up(BOX)])).not.toContain('移除服务器')
    const asked = settings([LOCAL, up(BOX, { name: '生产机' })], MAC, BOX.key)
    expect(asked).toContain('移除服务器')
    expect(asked).toContain('value="生产机"')
    expect(asked).toContain('暂时没有：手机在局域网里直连')
  })

  it('ask to update this app where the server keeps a newer backend', () => {
    expect(settings([LOCAL, up(BOX, { newer: true, version: '9.0.0' })], MAC, BOX.key)).toContain('服务器上的后端是 9.0.0，比这个应用新')
  })

  it('offer shared storage only once a server reported it, and to take it back after', () => {
    expect(settings([LOCAL, up(BOX)], MAC, BOX.key)).not.toContain('共享')
    expect(settings([LOCAL, failed(BOX, { kind: 'ssh-shared-storage', filesystem: 'lustre' })])).toContain('接受共享存储并连接')
    expect(settings([LOCAL, up({ ...BOX, location: { kind: 'ssh', host: 'dev@box', allowSharedStorage: true } })], MAC, BOX.key)).toContain('允许共享数据目录')
  })

  it('give the commands that install Node 24 as the default', () => {
    const html = settings([LOCAL, failed(UBUNTU, { kind: 'node-old', version: 'v22.11.0', path: '/usr/bin/node' })], WINDOWS)
    expect(html).toContain('「Ubuntu」里的 Node 是 v22.11.0，需要 24 以上。')
    expect(html).toContain('<code>nvm install 24 &amp;&amp; nvm alias default 24</code>')
    expect(html).toContain('<code>sudo apt-get install -y nodejs</code>')
  })

  it('say what to do for each problem in a distro', () => {
    const cases: [BackendProblem, string[]][] = [
      [{ kind: 'wsl-unavailable' }, ['这台电脑没有装 WSL。', '<code>wsl --install</code>']],
      [{ kind: 'wsl-unknown', detail: 'E_ACCESSDENIED' }, ['wsl.exe 没有回答', '<pre class="backend-location-detail">E_ACCESSDENIED</pre>']],
      [{ kind: 'distro-missing', distro: 'Arch' }, ['找不到发行版「Arch」。', '连接另一个发行版']],
      [{ kind: 'distro-wsl1', distro: 'Legacy' }, ['「Legacy」是 WSL 1 的发行版。', '<code>wsl --set-version Legacy 2</code>']],
      [{ kind: 'arch', arch: 'arm64' }, ['「Ubuntu」是 arm64 的发行版，目前只支持 x64。']],
      [{ kind: 'login-environment' }, ['登录 shell 没有回应', '<code>wsl -d Ubuntu</code>']],
      [{ kind: 'install', detail: 'tar: no space left' }, ['没能把后端装进「Ubuntu」。', 'tar: no space left']],
      [{ kind: 'pty', detail: "libc.so.6: version `GLIBC_2.31' not found" }, ['「Ubuntu」的系统库太旧。', 'Ubuntu 20.04', 'GLIBC_2.31']],
      [{ kind: 'pty', detail: 'Cannot find module pty.node' }, ['「Ubuntu」里的后端没能加载终端组件。', '与这台机器无关', 'Cannot find module pty.node']],
      [{ kind: 'start', detail: 'exited with 1' }, ['「Ubuntu」里的后端没能启动。', '<code>~/.antumi/logs/core.log</code>', 'exited with 1']]
    ]
    for (const [problem, expected] of cases) {
      const html = settings([LOCAL, failed(UBUNTU, problem)], WINDOWS)
      for (const text of expected) expect(html, problem.kind).toContain(text)
    }
  })

  it('say what to do for each problem on a server', () => {
    const cases: [BackendProblem, string[]][] = [
      [{ kind: 'ssh-unavailable' }, ['这台电脑上找不到 ssh。', 'OpenSSH 客户端']],
      [{ kind: 'ssh-host-key', detail: 'Host key verification failed.' }, ['还没有确认过「dev@box」的主机密钥', '<code>ssh dev@box</code>', 'Host key verification failed.']],
      [{ kind: 'ssh-host-key', detail: 'Host key verification failed.', changed: { name: 'box.example.com', file: null } }, ['「dev@box」的主机密钥变了。', '<code>ssh-keygen -R box.example.com</code>', '<code>ssh dev@box</code>', 'Host key verification failed.']],
      [{ kind: 'ssh-host-key', detail: '', changed: { name: '[box]:2222', file: '/home/me/work hosts' } }, ['<code>ssh-keygen -R &quot;[box]:2222&quot; -f &quot;/home/me/work hosts&quot;</code>']],
      [{ kind: 'ssh-host-key', detail: '', changed: { name: null, file: null } }, ['<code>ssh-keygen -R box</code>']],
      [{ kind: 'ssh-auth', detail: 'Permission denied (publickey).' }, ['登录「dev@box」要输入密码或口令。', 'ssh-add', 'Permission denied (publickey).']],
      [{ kind: 'ssh-unreachable', detail: 'Could not resolve hostname box' }, ['连不上「dev@box」。', 'Could not resolve hostname box']],
      [{ kind: 'ssh-shared-storage', filesystem: 'lustre' }, ['共享文件系统（lustre）', '接受共享存储并连接', '数据库仍在共享盘上']],
      [{ kind: 'os', os: 'MINGW64_NT-10.0' }, ['「dev@box」运行的是 MINGW64_NT-10.0，后端只能运行在 Linux 或 macOS 上。']],
      [{ kind: 'arch', arch: 'riscv64' }, ['「dev@box」是 riscv64，后端只有 x86_64 和 aarch64 的。']],
      [{ kind: 'linger' }, ['ssh 断开时结束你的所有进程', '<code>sudo loginctl enable-linger $USER</code>']],
      [{ kind: 'node-old', version: 'v20.1.0', path: '/usr/bin/node' }, ['「dev@box」上的 Node 是 v20.1.0，需要 24 以上。', '后端用服务器上的 Node']],
      [{ kind: 'pty', detail: "libstdc++.so.6: version `GLIBCXX_3.4.28' not found" }, ['「dev@box」的系统库太旧。', 'Ubuntu 20.04', 'C++ 系统库', 'GLIBCXX_3.4.28']],
      [{ kind: 'pty', detail: 'invalid ELF header' }, ['「dev@box」上的后端没能加载终端组件。', '更新 Antumi', 'invalid ELF header']],
      [{ kind: 'start', detail: 'exited with 1' }, ['「dev@box」上的后端没能启动。', '服务器上的', 'exited with 1']],
      [{ kind: 'node-download', detail: 'the machine could not download it' }, ['没能在「dev@box」上装好 Node 24。', '国内镜像', 'the machine could not download it', 'nvm install 24']]
    ]
    for (const [problem, expected] of cases) {
      const html = settings([LOCAL, failed(BOX, problem)])
      for (const text of expected) expect(html, problem.kind).toContain(text)
    }
  })

  it('read in English', () => {
    setLocale('en')
    const html = settings([LOCAL, failed(UBUNTU, { kind: 'node-old', version: 'v20.0.0', path: '/usr/bin/node' })], WINDOWS)
    expect(html).toContain('Node in Ubuntu is v20.0.0; 24 or later is needed.')
    expect(html).toContain('Did not start')
  })
})

describe('adding a server', () => {
  it('takes what ssh takes as a destination, and nothing that reads as an option', () => {
    expect(sshDestination(' dev@box ')).toBe('dev@box')
    expect(sshDestination('my-alias')).toBe('my-alias')
    for (const typed of ['-oProxyCommand=x', 'dev@box rm', '']) expect(sshDestination(typed)).toBeNull()
  })

  it('says why a change was not made', () => {
    expect(changeProblem('done')).toBeNull()
    expect(changeProblem('full')).toContain('20')
    expect(changeProblem('last')).toBe('至少要连着一台电脑')
  })
})

describe('the menu', () => {
  const menu = (hosts: ConnectedHost[]) => {
    useBackendLocation.setState({ hosts })
    return renderToStaticMarkup(createElement(BackendLocationMenu))
  }

  it('stays away while there is only this machine', () => {
    expect(menu([])).toBe('')
    expect(menu([LOCAL])).toBe('')
  })

  it('names the one host that is on, or counts several', () => {
    expect(menu([LOCAL, BOX])).toContain('aria-label="运行位置：本机"')
    expect(menu([LOCAL, up(BOX, { state: 'interrupted' })])).toContain('已连接 1/2')
  })

  it('shows a dot for what most needs looking at, and none while all is well', () => {
    expect(menu([LOCAL, up(BOX)])).not.toContain('data-level')
    expect(menu([up(UBUNTU, { state: 'starting' }), failed(BOX, { kind: 'linger' })])).toContain('data-level="danger"')
  })
})

describe('the page while no host is there', () => {
  const overlay = () => renderToStaticMarkup(createElement(BackendLocationOverlay))

  it('is covered only when none is up, and never by this machine starting', () => {
    const starting = up(BOX, { state: 'starting' })
    expect(waitingFor([{ ...LOCAL, on: false, state: 'off' }, starting])).toEqual([starting])
    expect(waitingFor([LOCAL, starting])).toEqual([])
    expect(waitingFor([up(LOCAL, { state: 'starting' }), starting])).toEqual([])
    expect(waitingFor([up(BOX, { state: 'interrupted' })])).toEqual([])
    expect(waitingFor([failed(LOCAL, { kind: 'start', detail: '' })])).toEqual([])
    expect(waitingFor([])).toEqual([])
  })

  it('says how each fares, and leaves the settings page free', () => {
    vi.stubGlobal('window', { antumi: { platform: 'darwin' } })
    useBackendLocation.setState({ hosts: [{ ...LOCAL, on: false, state: 'off' }, failed(BOX, { kind: 'linger' })] })
    const html = overlay()
    expect(html).toContain('没有连上任何一台电脑')
    expect(html).toContain('起不来')
    expect(html).toContain('重试')
    expect(html).not.toContain('本机')
    useWindow.setState({ settingsOpen: true })
    expect(overlay()).toBe('')
    useWindow.setState({ settingsOpen: false })
  })

  it('is covered while the one host there is moves, on HarmonyOS', () => {
    useBackendLocation.setState({ hosts: [LOCAL, BOX], movingTo: BOX.key })
    expect(overlay()).toContain('正在连接…')
  })
})
