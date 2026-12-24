import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { usageProjects } from './usage-projects'
import { usageEvents, usageReach, usageReport } from './usage-report'
import { ReportRequest, type ReportAnswer } from './usage-report-worker-messages'

const { database, filter, now, folders, routed, prices, ...lookup } = ReportRequest.parse(workerData)
const db = new DatabaseSync(database, { readOnly: true })
const events = usageEvents(db, usageReach(filter, now), routed, prices)
const oldest = db.prepare('SELECT min(at) AS at FROM usage_records').get()?.at
db.close()
const { project, found } = await usageProjects(events, lookup, folders)
const answer: ReportAnswer = { report: usageReport(events, filter, { now, project, since: typeof oldest === 'number' ? oldest : null }), folders: found }
parentPort?.postMessage(answer)
