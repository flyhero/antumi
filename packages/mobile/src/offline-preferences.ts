import type { Computer, Settings } from './storage'

// What one pairing chose for the computer-offline notice. Kept per computer, so changing A never
// sends A's topic to B.

export type OfflinePreference = { alerts: boolean; recovery: boolean; url: string | null }

type Choice = Partial<Pick<Computer, 'offlineAlerts' | 'offlineRecovery' | 'offlinePushUrl'>>

export function offlinePreference(computer: Choice | null | undefined): OfflinePreference {
  const alerts = computer?.offlineAlerts ?? false
  return {
    alerts,
    recovery: alerts && (computer?.offlineRecovery ?? false),
    url: computer?.offlinePushUrl ?? null
  }
}

// A pairing made by an older build kept no choice of its own: the app had one global setting, used
// for whichever computer was connected. Give it once to the most recently paired computer only,
// which is the one that setting was last used for, and never copy it to another pairing.
export function migrateOfflinePreferences(
  computers: readonly Computer[],
  settings: Pick<Settings, 'offlineAlerts' | 'offlineRecovery' | 'offlinePushUrl' | 'offlinePrefsMigrated'>
): { computers: Computer[]; migrated: boolean } {
  if (settings.offlinePrefsMigrated) return { computers: [...computers], migrated: false }
  const legacy = settings.offlineAlerts || settings.offlineRecovery || settings.offlinePushUrl != null
  const first = computers[0]
  if (!legacy || !first || first.offlineAlerts !== undefined) return { computers: [...computers], migrated: true }
  return {
    computers: [{ ...first, offlineAlerts: settings.offlineAlerts, offlineRecovery: settings.offlineRecovery, offlinePushUrl: settings.offlinePushUrl }, ...computers.slice(1)],
    migrated: true
  }
}
