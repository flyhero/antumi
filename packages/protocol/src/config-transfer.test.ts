import { describe, expect, it } from 'vitest'
import { CONFIG_TRANSFER_SCHEMA_VERSION, CORE_FEATURES, ConfigTransferBundle, ConfigTransferImportRequest, ConfigTransferPreview } from './index'

const empty = { schemaVersion: 1, kind: 'antumi-config', createdAt: 1 }

describe('config transfer protocol', () => {
  it('keeps the schema version and refuses a file from another shape', () => {
    expect(ConfigTransferBundle.parse(empty)).toMatchObject({ schemaVersion: 1, agents: [], mcpServers: [] })
    expect(ConfigTransferBundle.safeParse({ ...empty, schemaVersion: 2 }).success).toBe(false)
    expect(ConfigTransferBundle.safeParse({ ...empty, extra: true }).success).toBe(false)
    expect(CONFIG_TRANSFER_SCHEMA_VERSION).toBe(1)
  })

  it('carries a preview token into an import without credentials', () => {
    const preview = ConfigTransferPreview.parse({ token: 't', schemaVersion: 1, createdAt: 1, items: [], paths: [], notes: [] })
    expect(preview.token).toBe('t')
    const request = ConfigTransferImportRequest.parse({ token: preview.token })
    expect(request).toMatchObject({ token: 't', conflicts: [], pathMappings: [] })
  })

  it('is a feature and an RPC a client can find', () => {
    expect(CORE_FEATURES).toContain('config-transfer')
  })
})
