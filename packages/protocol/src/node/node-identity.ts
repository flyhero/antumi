import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

// A node's own identity (docs/PRD 跨主机智能体团队, FR-01): one id and one fingerprint per home
// folder, stable across restarts, generated on first ask and never rewritten once written. The id
// is what a pairing record holds for the other node; the fingerprint stands in for a public key
// until one exists (FR-01 交换节点身份：公钥指纹/节点 ID).
export const NodeIdentity = z.object({
  nodeId: z.string().trim().min(1).max(200),
  publicKeyFingerprint: z.string().trim().min(1).max(500)
})
export type NodeIdentity = z.infer<typeof NodeIdentity>

const FILE = 'node.json'

export function readNodeIdentity(home: string): NodeIdentity | null {
  try {
    const parsed = NodeIdentity.safeParse(JSON.parse(readFileSync(path.join(home, FILE), 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// Writes the identity if the folder holds none yet; the first one written is the one that stays.
export function writeNodeIdentity(home: string, identity: NodeIdentity): NodeIdentity {
  const held = readNodeIdentity(home)
  if (held) return held
  writeFileSync(path.join(home, FILE), JSON.stringify(identity), { mode: 0o600 })
  return identity
}

// A fresh identity: a random id and the fingerprint derived from it.
export function generateNodeIdentity(): NodeIdentity {
  const nodeId = randomUUID()
  return { nodeId, publicKeyFingerprint: nodeFingerprint(nodeId) }
}

// The fingerprint of a node id, as a hex sha256 of it.
export function nodeFingerprint(nodeId: string): string {
  return createHash('sha256').update(nodeId).digest('hex')
}