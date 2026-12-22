import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { LinuxBackendArchive } from './linux-backend'

// The archives pack-linux-backend and pack-mac-backend made, one per system and architecture, where
// the installer put them (resources/linux-backend). A build without them runs its backend on this
// machine only.

// A machine the backend is installed on (a WSL distro, an SSH host), as the archives and Node's own
// builds name it.
export const REMOTE_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const
export type RemotePlatform = (typeof REMOTE_PLATFORMS)[number]

const Manifest = z.object({ file: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })

// What `uname -s` and `uname -m` say, as the archive names it: null for a system the backend does
// not run on, else the platform, null for an architecture there is none for.
export function remoteSystem(kernel: string): 'linux' | 'darwin' | null {
  return kernel === 'Linux' ? 'linux' : kernel === 'Darwin' ? 'darwin' : null
}

export function remotePlatform(system: 'linux' | 'darwin', machine: string): RemotePlatform | null {
  if (machine === 'x86_64') return `${system}-x64`
  if (machine === 'aarch64' || machine === 'arm64') return `${system}-arm64`
  return null
}

// `subfolder` is where under `resources` they are: the installer's, or '' for the pack scripts' own
// output folder.
export async function bundledRemoteBackend(resources: string, platform: RemotePlatform, subfolder = 'linux-backend'): Promise<LinuxBackendArchive | null> {
  const folder = join(resources, subfolder)
  try {
    const manifest = Manifest.parse(JSON.parse(await readFile(join(folder, `backend-${platform}.json`), 'utf8')))
    return { file: join(folder, manifest.file), sha256: manifest.sha256 }
  } catch {
    return null
  }
}
