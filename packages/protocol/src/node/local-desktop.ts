// The marker a desktop app sets only on the core it launches on this computer. Source runs and
// smoke tests set the same marker; a backend on WSL, over SSH, or one started any other way does
// not inherit it, so core can tell a local desktop launch from loopback RPC alone.
export const LOCAL_DESKTOP_ENV = 'ANTUMI_DESKTOP_LOCAL'
export const LOCAL_DESKTOP_MARKER = '1'

export function localDesktopLaunch(env: NodeJS.ProcessEnv = process.env): boolean {
  // A process inside WSL or reached through SSH is a remote backend even if a marker leaked into
  // its environment; packaged local desktop cores also run on Electron's own Node.
  if (env.SSH_CONNECTION || env.SSH_TTY || env.WSL_DISTRO_NAME || env.WSL_INTEROP) return false
  return env[LOCAL_DESKTOP_ENV] === LOCAL_DESKTOP_MARKER || Boolean(process.versions.electron)
}
