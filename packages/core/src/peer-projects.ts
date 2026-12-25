import { readJsonIfExists, writePrivateJson } from '@antumi/protocol/node'
import path from 'node:path'
import { z } from 'zod'

const Saved = z.object({ paths: z.array(z.string().trim().min(1).max(2000)).catch([]) }).catch({ paths: [] })
const MAX_DECLARED = 50

export function samePeerProjectPath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function unique(paths: readonly string[]): string[] {
  const out: string[] = []
  for (const item of paths) {
    const trimmed = item.trim()
    if (!trimmed || out.some((existing) => samePeerProjectPath(existing, trimmed))) continue
    out.push(trimmed)
  }
  return out.slice(0, MAX_DECLARED)
}

// FR-03/HC-02: the project paths this node declares to paired nodes via `projects.list`, so the
// initiator can choose a repository for a remote member instead of relying on auto-inference.
// Recently used projects are declared implicitly; the operator can also declare checkouts that no
// task or conversation has used on this node yet. Paths only — never credentials or repo identity.
export class PeerProjectStore {
  private explicit: string[] = []

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    this.explicit = unique(Saved.parse(await readJsonIfExists(this.file).catch(() => null)).paths)
  }

  explicitPaths(): readonly string[] {
    return [...this.explicit]
  }

  declared(recent: readonly string[]): string[] {
    return unique([...recent, ...this.explicit])
  }

  async set(paths: readonly string[]): Promise<string[]> {
    this.explicit = unique(paths)
    await writePrivateJson(this.file, { paths: this.explicit })
    return [...this.explicit]
  }
}
