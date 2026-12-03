import { describe, expect, it } from 'vitest'
import { migrateOfflinePreferences, offlinePreference } from './offline-preferences'
import type { Computer, Settings } from './storage'

function computer(key: string, extra: Partial<Computer> = {}): Computer {
  return { key, name: key, port: 7820, hosts: [], bridges: [], deviceId: key, access: 'view', pairedAt: 1, lastOnlineAt: null, ...extra }
}

const settings: Settings = {
  lock: false, backgroundConnection: false, conversationAlerts: false,
  offlineAlerts: true, offlineRecovery: true, offlinePushUrl: 'https://ntfy.sh/old', offlinePrefsMigrated: false
}

describe('offline notice preferences per pairing', () => {
  it('reads a pairing\'s own choice and never another\'s', () => {
    expect(offlinePreference(computer('a', { offlineAlerts: true, offlineRecovery: true, offlinePushUrl: 'https://ntfy.sh/a' }))).toEqual({
      alerts: true, recovery: true, url: 'https://ntfy.sh/a'
    })
    expect(offlinePreference(computer('b', { offlineAlerts: false, offlineRecovery: true, offlinePushUrl: 'https://ntfy.sh/b' }))).toEqual({
      alerts: false, recovery: false, url: 'https://ntfy.sh/b'
    })
    expect(offlinePreference(null)).toEqual({ alerts: false, recovery: false, url: null })
  })

  it('gives the old global choice to the most recently paired computer only, once', () => {
    const a = computer('a', { pairedAt: 2 })
    const b = computer('b', { pairedAt: 1 })
    const migrated = migrateOfflinePreferences([a, b], settings)
    expect(migrated.migrated).toBe(true)
    expect(migrated.computers[0]).toMatchObject({ key: 'a', offlineAlerts: true, offlineRecovery: true, offlinePushUrl: 'https://ntfy.sh/old' })
    expect(migrated.computers[1]).toEqual(b)
    // A second run is a no-op, so a later pairing cannot inherit the first one's topic.
    expect(migrateOfflinePreferences(migrated.computers, { ...settings, offlinePrefsMigrated: true })).toEqual({ computers: migrated.computers, migrated: false })
  })

  it('never overwrites a pairing that already has its own choice', () => {
    const a = computer('a', { offlineAlerts: false, offlineRecovery: false, offlinePushUrl: null })
    const migrated = migrateOfflinePreferences([a], settings)
    expect(migrated.migrated).toBe(true)
    expect(migrated.computers).toEqual([a])
  })

  it('keeps another pairing untouched when the newest one gets the legacy choice', () => {
    const a = computer('a')
    const b = computer('b', { offlineAlerts: true, offlineRecovery: false, offlinePushUrl: 'https://ntfy.sh/b' })
    const migrated = migrateOfflinePreferences([a, b], settings)
    expect(migrated.computers[1]).toEqual(b)
  })

  it('marks the migration done even with no stored choice or no pairing', () => {
    expect(migrateOfflinePreferences([], settings)).toEqual({ computers: [], migrated: true })
    expect(migrateOfflinePreferences([computer('a')], { ...settings, offlineAlerts: false, offlineRecovery: false, offlinePushUrl: null })).toEqual({
      computers: [computer('a')], migrated: true
    })
  })
})
