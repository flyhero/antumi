import { describe, expect, it, vi } from 'vitest'
import { executableOfCommand, openRegisteredApp, registeredExecutable, schemeOfUrl, type CheckinAppDeps } from './checkin-app'

const link = 'doubaoapp://'
const executable = 'D:\\软件\\Doubao\\Doubao.exe'

function windows(deps: CheckinAppDeps = {}) {
  return {
    platform: 'win32',
    registeredCommand: vi.fn(async () => `"${executable}" -- --open-url="%1"`),
    exists: vi.fn(async (file: string) => file === executable),
    launch: vi.fn(async () => true),
    showWindow: vi.fn(async () => 'shown' as const),
    openExternal: vi.fn(async () => {}),
    ...deps
  } satisfies CheckinAppDeps
}

describe('check-in app', () => {
  it('reads the executable from a registered command', () => {
    expect(schemeOfUrl(link)).toBe('doubaoapp')
    expect(schemeOfUrl('not a url')).toBeNull()
    expect(executableOfCommand(`"${executable}" -- --open-url="%1"`)).toBe(executable)
    expect(executableOfCommand('C:\\Program Files\\Doubao\\Doubao.exe --open-url="%1"')).toBe('C:\\Program Files\\Doubao\\Doubao.exe')
    expect(executableOfCommand('')).toBeNull()
  })

  it('takes a registered executable only while it is there', async () => {
    const deps = windows()
    expect(await registeredExecutable(link, deps)).toBe(executable)
    expect(deps.registeredCommand).toHaveBeenCalledWith('doubaoapp')
    expect(await registeredExecutable(link, windows({ exists: async () => false }))).toBeNull()
    expect(await registeredExecutable(link, windows({ registeredCommand: async () => null }))).toBeNull()
  })

  it('launches the executable and shows its window without opening the link', async () => {
    const deps = windows()
    expect(await openRegisteredApp(link, deps)).toBe(true)
    expect(deps.launch).toHaveBeenCalledWith(executable)
    expect(deps.showWindow).toHaveBeenCalledWith(executable)
    expect(deps.openExternal).not.toHaveBeenCalled()
  })

  it('asks the user to open the app when no window appeared, not when it could not look', async () => {
    const deps = windows({ showWindow: async () => 'no-window' })
    expect(await openRegisteredApp(link, deps)).toBe(false)
    expect(deps.openExternal).not.toHaveBeenCalled()
    expect(await openRegisteredApp(link, windows({ showWindow: async () => 'unknown' }))).toBe(true)
  })

  it('falls back to the link when nothing could be launched', async () => {
    for (const missing of [{ registeredCommand: async () => null }, { launch: async () => false }]) {
      const deps = windows(missing)
      expect(await openRegisteredApp(link, deps)).toBe(true)
      expect(deps.openExternal).toHaveBeenCalledWith(link)
    }
    expect(await openRegisteredApp(link, windows({ registeredCommand: async () => null, openExternal: async () => { throw new Error('no handler') } }))).toBe(false)
  })

  it('does nothing off Windows', async () => {
    const deps = windows({ platform: 'darwin' })
    expect(await openRegisteredApp(link, deps)).toBe(false)
    expect(deps.launch).not.toHaveBeenCalled()
    expect(deps.openExternal).not.toHaveBeenCalled()
  })
})
