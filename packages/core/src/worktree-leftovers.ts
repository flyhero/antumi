import { execFileAsync } from './hidden-exec'

// A name, an ignore rule or a copy instruction proves nothing about the bytes
// present now. Keep the whole ignored subtree without walking it.
export async function keptLeftovers(dir: string, _repo: string | null): Promise<string[] | null> {
  let listing: string
  try {
    listing = (await execFileAsync('git', ['--no-optional-locks', '-C', dir, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching'])).stdout
  } catch {
    return null
  }
  if (!listing.includes('!! ')) return []
  return listing.split('\0').flatMap((line) => line.startsWith('!! ') ? [line.slice(3)] : [])
}
