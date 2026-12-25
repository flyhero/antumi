import type { ProjectColor } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'
import { hostOwner } from './host-storage'
import { hostKeys, perHost } from './hosts'

// The projects' colours without those of a state: the green of one that is connected, the yellow and
// orange of one that needs care, the red of one that failed.
export const HOST_COLORS = ['blue', 'pink', 'teal', 'purple'] as const satisfies readonly ProjectColor[]

// The colour a computer has wherever it stands among others: by its own id, or where it is reached
// until it has said that. Mixed well (FNV-1a), as addresses often differ by a digit.
export function ownColor(owner: string): ProjectColor {
  let hash = 0x811c9dc5
  for (const char of owner) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 0x01000193)
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d)
  const mixed = (hash ^ (hash >>> 12)) >>> 0
  // Green was a fifth: those that had it are spread over the rest, and the others keep theirs.
  const fifth = mixed % 5
  return HOST_COLORS[fifth < 4 ? fifth : Math.floor(mixed / 5) % 4] ?? 'blue'
}

const given = perHost((_host): { owner: string | null; color: ProjectColor } => ({ owner: null, color: 'blue' }))

// Of two that share a colour the later one takes the next free, and keeps it for as long as it is
// here: nothing is saved, and no computer changes colour because another came or went.
export function hostColor(host: HostKey): ProjectColor {
  const held = given(host)
  const owner = hostOwner(host)
  if (held.owner === owner) return held.color
  const keys = hostKeys()
  if (!keys.includes(host)) return ownColor(owner)
  const settled = (key: HostKey) => given(key).owner === hostOwner(key)
  const taken = new Set(keys.filter(settled).map((key) => given(key).color))
  // In the list's order, whichever is asked for first.
  for (const key of keys) {
    if (settled(key)) continue
    const own = ownColor(hostOwner(key))
    const from = HOST_COLORS.findIndex((color) => color === own)
    const color = HOST_COLORS.map((_, step) => HOST_COLORS[(from + step) % HOST_COLORS.length] ?? own).find((each) => !taken.has(each)) ?? own
    Object.assign(given(key), { owner: hostOwner(key), color })
    taken.add(color)
  }
  return given(host).color
}
