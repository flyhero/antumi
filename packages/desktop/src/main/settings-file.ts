import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

// The small JSON files the app keeps beside its other preferences.

export const isMissingFile = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT'

// Replaces the file in one step. `aside`: what is there could not be read, or not all of it, so it is
// moved to a name beside the file rather than lost. Refusing to write would lose nothing either, but
// would leave a user whose file broke unable to change anything until they mend it by hand.
export async function writeSettingsFile(file: string, value: unknown, aside: boolean): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  await writeFile(temporary, JSON.stringify(value, null, 2))
  if (aside) {
    const kept = `${file}.unreadable-${Date.now()}`
    await rename(file, kept).then(
      () => console.error(`[antumi] ${file} could not be read in full; what it held is kept in ${kept}`),
      (error: unknown) => { if (!isMissingFile(error)) throw error }
    )
  }
  await rename(temporary, file)
}
