declare const __ANTUMI_BUILD_ID__: string | undefined

// Which build of the app's backend is running, set by bundle-backend.mjs; null when core runs from
// source, where the code can change under the same version.
export function buildId(): string | null {
  return typeof __ANTUMI_BUILD_ID__ === 'string' ? __ANTUMI_BUILD_ID__ : null
}
