import { randomUUID } from 'node:crypto'
import { mkdir, open, rm } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import path from 'node:path'

// A file dropped into the interface in a browser, saved where the backend can read it: agents take
// attachments by path, and the browser's own path means nothing here.

export class DropTooLarge extends Error {}

// The last part of the name, without what a file system refuses (Windows' rules, the narrowest).
export function dropName(given: string): string {
  const last = given.split(/[\\/]/).at(-1) ?? ''
  const clean = last.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/[. ]+$/, '').trim()
  if (!clean || /^\.+$/.test(clean)) return 'file'
  const named = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(clean) ? `_${clean}` : clean
  if (Buffer.byteLength(named) <= 200) return named
  // Too long: the extension stays, the rest is cut.
  const extension = path.extname(named).slice(0, 20)
  let stem = named.slice(0, named.length - path.extname(named).length)
  while (Buffer.byteLength(stem + extension) > 200) stem = [...stem].slice(0, -1).join('')
  return stem + extension
}

export async function saveDrop(root: string, name: string, body: Readable, maxBytes: number): Promise<string> {
  const dir = path.join(root, randomUUID())
  const file = path.join(dir, dropName(name))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    const handle = await open(file, 'wx', 0o600)
    try {
      let size = 0
      // One write at a time holds a fast sender back. The stream outlives a refusal, to be answered.
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBytes) throw new DropTooLarge()
        await handle.writeFile(chunk)
      }
    } finally {
      await handle.close()
    }
    return file
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
