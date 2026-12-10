import { describe, expect, it } from 'vitest'
import type { ConfigTransferPreviewItem } from '@antumi/protocol'
import { previewCounts, skipsForPrompt } from './ConfigTransferSettings'

const item = (overrides: Partial<ConfigTransferPreviewItem>): ConfigTransferPreviewItem => ({
  category: 'chatCommands',
  sourceId: 'source',
  name: 'review',
  action: 'create',
  targetId: null,
  needsPrompt: true,
  notes: [],
  ...overrides
})

describe('config transfer preview counts', () => {
  it('counts a new command only once a prompt is typed here, and says how many will be skipped', () => {
    const items = [
      item({ sourceId: 'filled', name: 'review' }),
      item({ sourceId: 'blank', name: 'deploy' }),
      item({ sourceId: 'existing', name: 'status', action: 'update', needsPrompt: false }),
      item({ sourceId: 'conflict', name: 'summary', action: 'conflict', needsPrompt: false })
    ]
    const prompts: Record<string, string> = { filled: 'Review the change', blank: '   ' }
    const counts = previewCounts(items, (entry) => prompts[entry.sourceId])
    expect(counts).toEqual({ create: 1, update: 1, conflict: 1, skip: 1 })
  })

  it('needs no prompt for an entry the file could create on its own', () => {
    const entry = item({ needsPrompt: false })
    expect(skipsForPrompt(entry, undefined)).toBe(false)
    expect(previewCounts([entry], () => undefined)).toEqual({ create: 1, update: 0, conflict: 0, skip: 0 })
  })

  it('counts an unmapped command as skipped even when a prompt was entered for it earlier', () => {
    const unmapped = item({ needsPrompt: false, skipReason: 'path-missing' })
    const incomplete = item({ category: 'modelProviders', action: 'conflict', needsPrompt: false, skipReason: 'needs-completion' })
    expect(previewCounts([unmapped, incomplete], () => 'An earlier prompt')).toEqual({ create: 0, update: 0, conflict: 0, skip: 2 })
  })
})
