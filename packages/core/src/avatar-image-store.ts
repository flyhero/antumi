import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AvatarImageId, MAX_AVATAR_IMAGE_BYTES, MAX_AVATAR_IMAGE_SIDE } from '@antumi/protocol'
import { IMAGE_MIME, inspectImage, type ImageFacts } from './image-file'
import { Rejection } from './rejection'

const refused = () => new Rejection('avatar-image-invalid', '头像须是 PNG、JPEG 或 WebP 图片，且不超过 512×512、192KB')

function accepted(bytes: Uint8Array): ImageFacts {
  let facts: ImageFacts
  try { facts = inspectImage(bytes) } catch { throw refused() }
  if (facts.format === 'gif' || bytes.byteLength > MAX_AVATAR_IMAGE_BYTES || Math.max(facts.width, facts.height) > MAX_AVATAR_IMAGE_SIDE) throw refused()
  return facts
}

// The pictures of agents and teams, one file each, named by the hash of what it holds. One goes once
// no saved agent or team has it; a team run from before then shows the team's badge instead.
export class AvatarImageStore {
  // Uploaded and not yet seen on an agent or team: the form holding it may still be saved.
  private readonly pending = new Set<string>()

  constructor(private readonly dir: string) {}

  put(data: string): string {
    const { bytes } = accepted(Buffer.from(data, 'base64'))
    const id = createHash('sha256').update(bytes).digest('hex')
    this.pending.add(id)
    if (this.bytes(id)) return id
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const partial = path.join(this.dir, `.${randomUUID()}`)
    writeFileSync(partial, bytes, { mode: 0o600 })
    renameSync(partial, path.join(this.dir, id))
    return id
  }

  // `used`: the ids every saved agent and team has, archived ones too.
  prune(used: Iterable<string>): void {
    const kept = new Set(used)
    for (const id of kept) this.pending.delete(id)
    let files: string[]
    try { files = readdirSync(this.dir) } catch { return }
    for (const id of files) {
      if (AvatarImageId.safeParse(id).success && !kept.has(id) && !this.pending.has(id)) rmSync(path.join(this.dir, id), { force: true })
    }
  }

  // Null where this home has no such picture.
  data(id: string): string | null {
    return this.bytes(id)?.toString('base64') ?? null
  }

  dataUrl(id: string): string | null {
    const bytes = this.bytes(id)
    if (!bytes) return null
    try { return `data:${IMAGE_MIME[accepted(bytes).format]};base64,${bytes.toString('base64')}` } catch { return null }
  }

  private bytes(id: string): Buffer | null {
    // The id names a file, so nothing but a hash may reach the disk.
    if (!AvatarImageId.safeParse(id).success) return null
    try { return readFileSync(path.join(this.dir, id)) } catch { return null }
  }
}
