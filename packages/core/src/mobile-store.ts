import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { MOBILE_DEFAULT_PORT, MOBILE_EXTRA_HOSTS_MAX, MobileAccess, MobileExtraHost, MobilePlatform, MobilePort, MobilePushSubscription, MobilePushUrl } from '@antumi/protocol'

// Paired phones and the phone link's settings. Rows live in `mobile_devices` and
// `mobile_settings`, which TaskStore's migrations create.

export type StoredDevice = {
  id: string
  name: string
  platform: MobilePlatform
  publicKey: string
  access: MobileAccess
  pairedAt: number
  lastSeenAt: number | null
  // This phone's own notice when the computer stays unreachable, and one when it returns.
  offlineAlerts: boolean
  offlineRecovery: boolean
  // This phone's own push topic, used only for its offline notice; null keeps that notice local.
  notifyUrl: string | null
  // Whether this phone agreed that the bridge pushes its notice, so core may hand it over.
  notifyRelay: boolean
  // The bridge may hold this phone's destination (a commit was sent, or an old grant is being
  // replaced) without a confirmed answer. The phone stays out of the way until an explicit answer
  // says otherwise; a lost confirmation must never be read as "never installed".
  notifyArmed: boolean
}

export const MobileSettings = z.object({
  enabled: z.boolean().catch(false),
  port: MobilePort.catch(MOBILE_DEFAULT_PORT),
  pushUrl: MobilePushUrl.nullable().catch(null),
  projectRoot: z.string().nullable().catch(null),
  extraHosts: z.array(MobileExtraHost).max(MOBILE_EXTRA_HOSTS_MAX).catch([]),
  // Each phone's own push endpoint, by device id, kept here rather than in a column of its own.
  subscriptions: z.record(z.string(), MobilePushSubscription).catch({}),
  // The offline-notice handoff's version. Kept across core restarts, so a phone's confirmed state
  // is never older than a snapshot a restarted core sends.
  notifyVersion: z.number().int().nonnegative().catch(0)
})
export type MobileSettings = z.infer<typeof MobileSettings>

const DEFAULTS: MobileSettings = { enabled: false, port: MOBILE_DEFAULT_PORT, pushUrl: null, projectRoot: null, extraHosts: [], subscriptions: {}, notifyVersion: 0 }

const DeviceRow = z.object({
  id: z.string(),
  name: z.string(),
  platform: MobilePlatform,
  public_key: z.string(),
  access: MobileAccess.catch('view'),
  paired_at: z.number(),
  last_seen_at: z.number().nullable(),
  offline_alerts: z.number(),
  offline_recovery: z.number(),
  notify_url: z.string().nullable(),
  notify_relay: z.number(),
  notify_armed: z.number()
})

export class MobileStore {
  private readonly db: DatabaseSync

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
  }

  close(): void {
    this.db.close()
  }

  settings(): MobileSettings {
    const row = this.db.prepare('SELECT data FROM mobile_settings WHERE id = 1').get()
    if (!row) return DEFAULTS
    try {
      return MobileSettings.parse(JSON.parse(String(row.data)))
    } catch {
      return DEFAULTS
    }
  }

  saveSettings(settings: MobileSettings): void {
    this.db.prepare('INSERT INTO mobile_settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data').run(JSON.stringify(settings))
  }

  // Paired first, oldest first.
  devices(): StoredDevice[] {
    return this.db.prepare('SELECT * FROM mobile_devices ORDER BY paired_at, id').all().flatMap((raw) => {
      const row = DeviceRow.safeParse(raw)
      if (!row.success) return []
      const { id, name, platform, public_key, access, paired_at, last_seen_at, offline_alerts, offline_recovery, notify_url, notify_relay, notify_armed } = row.data
      return [{
        id, name, platform, publicKey: public_key, access, pairedAt: paired_at, lastSeenAt: last_seen_at,
        offlineAlerts: offline_alerts !== 0, offlineRecovery: offline_recovery !== 0,
        notifyUrl: notify_url, notifyRelay: notify_relay !== 0, notifyArmed: notify_armed !== 0
      }]
    })
  }

  device(id: string): StoredDevice | null {
    return this.devices().find((device) => device.id === id) ?? null
  }

  // A phone paired again (the same key) keeps its id, its notice choice, and takes the new name
  // and access.
  add(device: Omit<StoredDevice, 'lastSeenAt' | 'offlineAlerts' | 'offlineRecovery' | 'notifyUrl' | 'notifyRelay' | 'notifyArmed'> & { offlineAlerts?: boolean; offlineRecovery?: boolean; notifyUrl?: string | null; notifyRelay?: boolean; notifyArmed?: boolean }): void {
    this.db.prepare(`INSERT INTO mobile_devices (id, name, platform, public_key, access, paired_at, last_seen_at, offline_alerts, offline_recovery, notify_url, notify_relay, notify_armed) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, platform = excluded.platform, access = excluded.access, paired_at = excluded.paired_at`)
      .run(device.id, device.name, device.platform, device.publicKey, device.access, device.pairedAt, device.offlineAlerts ? 1 : 0, device.offlineRecovery ? 1 : 0, device.notifyUrl ?? null, device.notifyRelay ? 1 : 0, device.notifyArmed ? 1 : 0)
  }

  setAccess(id: string, access: MobileAccess): boolean {
    return Number(this.db.prepare('UPDATE mobile_devices SET access = ? WHERE id = ?').run(access, id).changes) > 0
  }

  // A URL of undefined leaves the column as it is; null or '' clears this phone's own topic.
  setOfflineAlerts(id: string, enabled: boolean, recovery: boolean, notifyUrl?: string | null): boolean {
    if (notifyUrl === undefined) {
      return Number(this.db.prepare('UPDATE mobile_devices SET offline_alerts = ?, offline_recovery = ? WHERE id = ?').run(enabled ? 1 : 0, recovery ? 1 : 0, id).changes) > 0
    }
    return Number(this.db.prepare('UPDATE mobile_devices SET offline_alerts = ?, offline_recovery = ?, notify_url = ? WHERE id = ?').run(enabled ? 1 : 0, recovery ? 1 : 0, notifyUrl || null, id).changes) > 0
  }

  setNotifyRelay(id: string, relay: boolean): void {
    this.db.prepare('UPDATE mobile_devices SET notify_relay = ? WHERE id = ?').run(relay ? 1 : 0, id)
  }

  setNotifyArmed(id: string, armed: boolean): void {
    this.db.prepare('UPDATE mobile_devices SET notify_armed = ? WHERE id = ?').run(armed ? 1 : 0, id)
  }

  // The bridge changed or went away: no phone's notice is handed to it until each agrees again.
  clearNotifyRelay(): void {
    this.db.prepare('UPDATE mobile_devices SET notify_relay = 0, notify_armed = 0').run()
  }

  seen(id: string, at: number): void {
    this.db.prepare('UPDATE mobile_devices SET last_seen_at = ? WHERE id = ?').run(at, id)
  }

  remove(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM mobile_devices WHERE id = ?').run(id).changes) > 0
  }
}
