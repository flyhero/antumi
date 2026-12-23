import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { z } from 'zod'
import { WEB_DEFAULT_PORT, WEB_ORIGINS_MAX, WebOrigin, WebPort } from '@antumi/protocol'
import { writePrivateJson } from '@antumi/protocol/node'

// Web access as kept in <home>/web-access.json, owner-only: the settings, and the signed-in
// browsers with a hash of each one's token, never the token.

const StoredWebDevice = z.object({
  id: z.string().min(1),
  name: z.string(),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  signedInAt: z.number(),
  lastSeenAt: z.number(),
  approvedBy: z.string().optional().catch(undefined)
})
export type StoredWebDevice = z.infer<typeof StoredWebDevice>

// An entry that cannot be read costs itself alone.
const each = <Item extends z.ZodType>(item: Item) => z.array(z.unknown()).catch([]).transform((entries) => entries.flatMap((entry) => {
  const read = item.safeParse(entry)
  return read.success ? [read.data] : []
}))

const newSecret = () => randomBytes(32).toString('base64url')

export const WebAccessSettings = z.object({
  enabled: z.boolean().catch(false),
  port: WebPort.catch(WEB_DEFAULT_PORT),
  origins: each(WebOrigin).transform((origins) => origins.slice(0, WEB_ORIGINS_MAX)),
  lanProxy: z.boolean().catch(false),
  // The interface files an app last put on this machine (web.provideFiles).
  files: z.string().nullable().catch(null),
  // Makes the addresses pictures are served under, which so outlive a restart (web-access-service).
  secret: z.string().min(32).catch(newSecret),
  devices: each(StoredWebDevice)
})
export type WebAccessSettings = z.infer<typeof WebAccessSettings>

export class WebAccessStore {
  private saving: Promise<void> = Promise.resolve()
  private unreadable = false

  constructor(private readonly file: string) {}

  load(): WebAccessSettings {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      const settings = WebAccessSettings.safeParse(saved)
      if (settings.success) return settings.data
      throw new Error('not an object')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        // Off, then, and set aside rather than written over.
        this.unreadable = true
        console.error('[antumi-core] web access settings could not be read, so web access is off:', error instanceof Error ? error.message : error)
      }
      return WebAccessSettings.parse({})
    }
  }

  // One write at a time, in the order asked.
  save(settings: WebAccessSettings): Promise<void> {
    const write = async () => {
      if (this.unreadable) {
        await rename(this.file, `${this.file}.unreadable`)
        this.unreadable = false
      }
      await writePrivateJson(this.file, settings)
    }
    this.saving = this.saving.catch(() => {}).then(write)
    return this.saving
  }

  async settled(): Promise<void> {
    await this.saving.catch(() => {})
  }
}
