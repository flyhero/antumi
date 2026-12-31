import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

// Keep every component, including the root. A junction can redirect a path even
// when the last component is the same directory we created.
export async function directoryIdentity(dir: string): Promise<string | null> {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir) return null
  const chain: string[] = []
  try {
    const root = path.parse(dir).root
    let at = root
    for (const part of dir.slice(root.length).split(path.sep)) {
      at = path.join(at, part)
      const info = await lstat(at, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink() || !info.ino) return null
      chain.push(`${info.dev}:${info.ino}:${info.birthtimeNs}`)
    }
    return path.relative(dir, await realpath(dir)) === '' ? chain.join('/') : null
  } catch {
    return null
  }
}
