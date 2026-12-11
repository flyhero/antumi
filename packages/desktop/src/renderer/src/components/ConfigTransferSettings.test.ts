import { describe, expect, it } from 'vitest'
import type { ConfigTransferPreviewItem } from '@antumi/protocol'
import { previewCounts } from './ConfigTransferSettings'
import { t } from '../i18n'

const item = (overrides: Partial<ConfigTransferPreviewItem>): ConfigTransferPreviewItem => ({
  category: 'chatCommands',
  sourceId: 'source',
  name: 'review',
  action: 'create',
  targetId: null,
  notes: [],
  ...overrides
})

describe('config transfer preview counts', () => {
  it('counts what the preview would add, update or meet as a conflict', () => {
    const items = [
      item({ sourceId: 'added', name: 'review' }),
      item({ sourceId: 'existing', name: 'status', action: 'update' }),
      item({ sourceId: 'conflict', name: 'summary', action: 'conflict' }),
      item({ sourceId: 'unmapped', name: 'deploy', skipReason: 'path-missing' })
    ]
    expect(previewCounts(items)).toEqual({ create: 1, update: 1, conflict: 1, skip: 1 })
  })

  it('says what the file carries besides dedicated credential values', () => {
    const hint = t('ConfigTransfer.exportHint')
    expect(hint).toContain('不含 API Key')
    expect(hint).toContain('MCP 参数或地址')
  })
})
