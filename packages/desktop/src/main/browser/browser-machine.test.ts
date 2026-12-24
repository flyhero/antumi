import { describe, expect, it } from 'vitest'
import { machinePartition, pluginPartition, SHARED_PARTITION } from './browser-machine'

const ID = 'b0a4f3a2-6a4c-4a6e-9d55-0d1f5c7f3c11'

describe('machinePartition', () => {
  it('names a machine, this one included, by its id, never by the shared name', () => {
    expect(machinePartition('local', ID)).toBe(`persist:antumi-browser-${ID}`)
    expect(machinePartition('local', null)).toMatch(/^persist:antumi-browser-at-/)
  })

  it('names another machine\'s by its id, however it is reached', () => {
    expect(machinePartition('ssh:box', ID)).toBe(`persist:antumi-browser-${ID}`)
    expect(machinePartition('ssh:dev@box', ID.toUpperCase())).toBe(`persist:antumi-browser-${ID}`)
  })

  it('names one with no id by its place, the same each time and apart from other places', () => {
    const box = machinePartition('ssh:box', null)
    expect(box).toMatch(/^persist:antumi-browser-at-[0-9a-f]{32}$/)
    expect(machinePartition('ssh:box', null)).toBe(box)
    // Electron folds case in the folder it makes of a name, so the two must differ beyond case.
    expect(machinePartition('ssh:Box', null).toLowerCase()).not.toBe(box)
    expect(machinePartition('ssh:box', '../antumi-plugin-x')).toBe(box)
  })
})

describe('pluginPartition', () => {
  const key = 'a'.repeat(64)

  it('keeps the name from before for the machine with the shared partition', () => {
    expect(pluginPartition(key, SHARED_PARTITION)).toBe(`persist:antumi-plugin-${key}`)
  })

  it('carries what sets another machine\'s partition apart', () => {
    expect(pluginPartition(key, machinePartition('ssh:box', ID))).toBe(`persist:antumi-plugin-${key}-${ID}`)
    expect(pluginPartition(key, machinePartition('ssh:box', null))).toMatch(new RegExp(`^persist:antumi-plugin-${key}-at-[0-9a-f]{32}$`))
  })
})
