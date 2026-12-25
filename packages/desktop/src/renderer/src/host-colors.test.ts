import './test-dom'
import { afterEach, expect, it, vi } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { HOST_COLORS, hostColor, ownColor } from './host-colors'
import { learnOwner } from './host-storage'
import { hostKeys, registerHost, removeHost } from './hosts'
import { uuid } from './test-two-hosts'

afterEach(() => { for (const host of hostKeys()) removeHost(host) })

const ssh = (n: number): HostKey => `ssh:build-${n}`
const many = Array.from({ length: 200 }, (_, n) => ssh(n))
const [first, other] = [many[0] ?? 'local', many.find((host) => ownColor(host) !== ownColor(many[0] ?? '')) ?? 'local']
const same = many.find((host) => host !== first && ownColor(host) === ownColor(first)) ?? 'local'

it('is never one that says how a computer stands, and is spread evenly', () => {
  expect(HOST_COLORS.filter((color) => ['red', 'orange', 'yellow', 'green'].includes(color))).toEqual([])
  for (const color of HOST_COLORS) expect(many.filter((host) => ownColor(host) === color).length).toBeGreaterThan(20)
})

it('is what it was before green was taken out, for all but those that had it', () => {
  // The fifth and the eleventh were green.
  expect(many.slice(0, 12).map(ownColor)).toEqual(['teal', 'pink', 'teal', 'blue', 'blue', 'pink', 'teal', 'blue', 'pink', 'purple', 'teal', 'blue'])
})

it('does not depend on a computer\'s place in the list, nor on those before it', () => {
  registerHost(first)
  registerHost(other)
  const colors = [hostColor(first), hostColor(other)]
  removeHost(first)
  expect(hostColor(other)).toBe(colors[1])
  registerHost(first)
  expect([hostColor(first), hostColor(other)]).toEqual(colors)
})

it('gives the later of two that share one the next free, which it keeps while it is here', () => {
  registerHost(first)
  registerHost(same)
  // Asked for the later one first: the list says which is later.
  const moved = hostColor(same)
  expect(hostColor(first)).toBe(ownColor(first))
  expect(moved).not.toBe(ownColor(same))
  removeHost(first)
  expect(hostColor(same)).toBe(moved)
  removeHost(same)
  registerHost(same)
  expect(hostColor(same)).toBe(ownColor(same))
})

it('is of the computer rather than of where it is reached, once that is known', () => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) })
  for (const host of [first, ssh(999)]) {
    registerHost(host)
    learnOwner(host, uuid(7), [])
    expect(hostColor(host)).toBe(ownColor(uuid(7)))
    removeHost(host)
  }
  vi.unstubAllGlobals()
})

it('gives every one of as many computers as there are colours its own', () => {
  const hosts = many.slice(0, HOST_COLORS.length)
  for (const host of hosts) registerHost(host)
  expect(new Set(hosts.map(hostColor)).size).toBe(HOST_COLORS.length)
})
