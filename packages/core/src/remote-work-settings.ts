import { DatabaseSync } from 'node:sqlite'
import { RemoteWorkSettings, RemoteWorkSettingsInput } from '@antumi/protocol'

// This node's configurable cross-host timeouts (PRD D8②/FR-06): the approval wait mode and the
// three timeouts, kept in its own database so a restart does not reset what the human chose.
export class RemoteWorkSettingsStore {
  private readonly db: DatabaseSync
  private current: RemoteWorkSettings = RemoteWorkSettings.parse({})

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('CREATE TABLE IF NOT EXISTS remote_work_settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)')
    const row = this.db.prepare('SELECT data FROM remote_work_settings WHERE id = 1').get()
    if (row) this.current = RemoteWorkSettings.parse(JSON.parse(String(row.data)))
  }
  close(): void { this.db.close() }

  get(): RemoteWorkSettings { return this.current }

  save(patch: RemoteWorkSettingsInput): RemoteWorkSettings {
    const next = RemoteWorkSettings.parse({ ...this.current, ...patch })
    this.db.prepare('INSERT INTO remote_work_settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data')
      .run(JSON.stringify(next))
    this.current = next
    return next
  }
}
