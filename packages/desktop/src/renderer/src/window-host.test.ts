import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const place = (key: string) => key === 'local' ? { kind: 'local' } : { kind: 'ssh', host: key.slice(4) }
const host = (key: string, state: 'off' | 'starting' | 'up' | 'interrupted' | 'failed') => ({
  key, location: place(key), name: null, on: state !== 'off', state, problem: null, version: null, newer: false, mismatch: null, distro: null,
  access: state === 'up' ? { where: key === 'local' ? null : place(key), filesHere: key === 'local' } : null
})
const SERVER = 'ssh:dev@box'
const OTHER = 'ssh:other@box'

// Main's answer once the test lets it, and what it pushes.
function stubMain(...answer: unknown[]) {
  let settle = () => {}
  const hosts = new Promise((resolve) => { settle = () => resolve(answer) })
  const listeners = new Set<(hosts: unknown) => void>()
  vi.stubGlobal('window', { antumi: { hosts: () => hosts, onHostsChanged: (listener: (hosts: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener) } } })
  return { settle, push: (...changed: unknown[]) => listeners.forEach((listener) => listener(changed)) }
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

async function start() {
  const { startWindowHosts } = await import('./window-host')
  const { hostKeys } = await import('./hosts')
  const { filesHere } = await import('./desktop-bridge')
  const stop = vi.fn()
  const started = vi.fn((key: string) => () => stop(key))
  void startWindowHosts(started)
  await settled()
  return { hostKeys, filesHere, started, stop }
}

beforeEach(() => { vi.resetModules() })
afterEach(() => { vi.unstubAllGlobals() })

it('starts on the host main tells of, and shows nothing under another name before', async () => {
  const main = stubMain(host('local', 'up'))
  const { hostKeys, started } = await start()
  expect(hostKeys()).toEqual([])
  main.settle()
  await settled()
  expect(hostKeys()).toEqual(['local'])
  expect(started).toHaveBeenCalledExactlyOnceWith('local')
})

it('shows a server that is starting, and connects once it is up', async () => {
  const main = stubMain(host(SERVER, 'starting'))
  main.settle()
  const { hostKeys, filesHere, started, stop } = await start()
  expect(started).not.toHaveBeenCalled()
  main.push(host(SERVER, 'up'))
  await settled()
  expect(hostKeys()).toEqual([SERVER])
  expect(filesHere(SERVER)).toBe(false)
  // Told again, as when it is given a name: it is not started over.
  main.push({ ...host(SERVER, 'up'), name: '生产机' })
  expect(started).toHaveBeenCalledExactlyOnceWith(SERVER)
  expect(stop).not.toHaveBeenCalled()
})

it('shows only those that are on, and starts none that did not', async () => {
  const main = stubMain(host('local', 'off'), host(SERVER, 'failed'), host(OTHER, 'starting'))
  main.settle()
  const { hostKeys, started } = await start()
  expect(hostKeys()).toEqual([SERVER, OTHER])
  expect(started).not.toHaveBeenCalled()
  main.push(host('local', 'off'), host(SERVER, 'failed'), host(OTHER, 'up'))
  expect(started).toHaveBeenCalledExactlyOnceWith(OTHER)
})

it('asks this machine from the start, and one out of reach until it is back', async () => {
  const main = stubMain(host('local', 'starting'), host(SERVER, 'interrupted'))
  main.settle()
  const { started, stop } = await start()
  expect(started.mock.calls).toEqual([['local'], [SERVER]])
  main.push(host('local', 'failed'), host(SERVER, 'up'))
  expect(stop).not.toHaveBeenCalled()
  expect(started).toHaveBeenCalledTimes(2)
})

it('keeps what one that failed after it was up had said, and goes on once it is back', async () => {
  const main = stubMain(host('local', 'up'), host(SERVER, 'up'))
  main.settle()
  const { hostKeys, started, stop } = await start()
  const { coreOf } = await import('./hosts')
  const store = coreOf(SERVER)
  main.push(host('local', 'up'), host(SERVER, 'interrupted'))
  main.push(host('local', 'up'), host(SERVER, 'failed'))
  expect(hostKeys()).toEqual(['local', SERVER])
  expect(coreOf(SERVER)).toBe(store)
  // As when it is tried again from its row.
  main.push(host('local', 'up'), host(SERVER, 'starting'))
  main.push(host('local', 'up'), host(SERVER, 'up'))
  expect(coreOf(SERVER)).toBe(store)
  expect(stop).not.toHaveBeenCalled()
  expect(started.mock.calls).toEqual([['local'], [SERVER]])
})

it('connects anew to one that was switched off and on again', async () => {
  const main = stubMain(host('local', 'off'), host(SERVER, 'up'))
  main.settle()
  const { started, stop } = await start()
  main.push(host('local', 'up'), host(SERVER, 'interrupted'))
  main.push(host('local', 'up'), host(SERVER, 'off'))
  expect(stop).toHaveBeenCalledExactlyOnceWith(SERVER)
  main.push(host('local', 'up'), host(SERVER, 'up'))
  expect(started.mock.calls).toEqual([[SERVER], ['local'], [SERVER]])
})

it('takes a change over an answer that was already on its way', async () => {
  const main = stubMain(host(SERVER, 'starting'))
  const { hostKeys, started } = await start()
  main.push(host('local', 'up'))
  main.settle()
  await settled()
  expect(hostKeys()).toEqual(['local'])
  expect(started).toHaveBeenCalledExactlyOnceWith('local')
})

it('has no store for one that is the same computer as another, until it takes its place', async () => {
  const main = stubMain(host('local', 'up'), { ...host(SERVER, 'off'), on: true, sameAs: 'local' })
  main.settle()
  const { hostKeys, started, stop } = await start()
  expect(hostKeys()).toEqual(['local'])
  main.push(host('local', 'off'), host(SERVER, 'up'))
  expect(stop).toHaveBeenCalledExactlyOnceWith('local')
  expect(hostKeys()).toEqual([SERVER])
  // Found out only once it was connected: its store goes.
  main.push({ ...host('local', 'off'), on: true, sameAs: SERVER }, host(SERVER, 'up'))
  main.push(host('local', 'up'), { ...host(SERVER, 'off'), on: true, sameAs: 'local' })
  expect(hostKeys()).toEqual(['local'])
  expect(started.mock.calls).toEqual([['local'], [SERVER], ['local']])
})

it('starts each of several, and ends the connection of one that leaves', async () => {
  const main = stubMain(host('local', 'up'), host(SERVER, 'up'))
  main.settle()
  const { hostKeys, started, stop } = await start()
  expect(started.mock.calls).toEqual([['local'], [SERVER]])
  main.push(host('local', 'up'))
  expect(stop).toHaveBeenCalledExactlyOnceWith(SERVER)
  expect(hostKeys()).toEqual(['local'])
})

it('is this machine where there is no main to ask, as in a browser', async () => {
  vi.stubGlobal('window', {})
  const { hostKeys } = await start()
  expect(hostKeys()).toEqual(['local'])
})
