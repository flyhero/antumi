import { access } from 'node:fs/promises'
import path from 'node:path'
import type { HostKey } from '../shared/backend-location'
import type { BackendSessions } from './backend-sessions'
import type { BackendFilePut } from './linux-backend/backend-elsewhere'

// This app's own interface files: what its window shows, and what a backend on another machine, which
// has none of its own, is given to serve to browsers (docs/WEB.md, 版本).

// Beside the asar in a packaged app: tar and the backend read them as plain files.
export function rendererFolder(app: { packaged: boolean; resources: string; main: string }): string {
  return app.packaged ? path.join(app.resources, 'renderer') : path.join(app.main, '..', 'renderer')
}

// Where a host's backend finds them, once put there; null for one on this machine, which has its own.
export async function putWebFiles(sessions: Pick<BackendSessions, 'access' | 'files' | 'toBackendPath'>, host: HostKey, folder: string): Promise<BackendFilePut | null> {
  if (!sessions.access(host)?.where) return null
  if (!await access(path.join(folder, 'web-build.json')).then(() => true, () => false)) return { kind: 'failed', detail: `${folder}: no web-build.json` }
  const files = sessions.files(host)
  if (files) return files.put(folder, 'web-files')
  const named = sessions.toBackendPath(host, folder)
  return named ? { kind: 'ok', path: named } : { kind: 'failed', detail: folder }
}
