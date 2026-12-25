import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import type { HostKey } from '../../shared/backend-location'
import { machinePartition, SHARED_PARTITION, validHostId } from './browser-machine'

// Which session (Electron partition) each machine's tabs live in, kept in the app's userData: a
// machine keeps the one it was first given, sign-ins included, whatever it is called or says of
// itself later. Nothing here ever deletes a partition's data.

const Assignment = z.object({
  partition: z.string().regex(/^persist:antumi-browser(?:-[0-9a-z-]+)?$/),
  // Every place the machine was reached at under this partition, oldest first.
  hosts: z.array(z.string().min(1)),
  hostId: z.string().optional()
})
type Assignment = z.infer<typeof Assignment>
const distinct = (values: readonly string[]) => new Set(values).size === values.length
const PartitionRecord = z.object({ partitions: z.array(Assignment) }).refine(({ partitions }) =>
  distinct(partitions.map((each) => each.partition)) && distinct(partitions.flatMap((each) => each.hosts)) && distinct(partitions.flatMap((each) => each.hostId ?? [])))

async function readRecord(file: string): Promise<Assignment[] | 'absent' | 'unreadable'> {
  try {
    return PartitionRecord.parse(JSON.parse(await readFile(file, 'utf8'))).partitions
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'absent'
    console.error(`[antumi] ${file} cannot be read; the browser runs without it`, error)
    return 'unreadable'
  }
}

export class BrowserPartitions {
  // What each machine has in this run: its tabs may be open in it, so another needs its own.
  private readonly held = new Map<string, string>()
  private writing: Promise<void> = Promise.resolve()
  private closed = false

  private constructor(private readonly file: string, private readonly assignments: Assignment[], private readonly kept: boolean, private reservedFor: HostKey | null = null) {}

  // Until it is on record, the partition every machine used to share, with its sign-ins, is kept for
  // `owner`, the one the app was on then; the others get their own. That goes on record once the owner
  // has connected: until then the next run decides again.
  // A record that is there but cannot be read does not say whose the shared partition is, so no
  // machine gets it: each goes by its own name for this run, and the file is left for the next one.
  static async load(file: string, owner: HostKey): Promise<BrowserPartitions> {
    const record = await readRecord(file)
    if (record === 'unreadable') return new BrowserPartitions(file, [], false)
    const known = record === 'absent' ? [] : record
    if (known.some(({ partition, hosts }) => partition === SHARED_PARTITION || hosts.includes(owner))) return new BrowserPartitions(file, known, true)
    return new BrowserPartitions(file, [{ partition: SHARED_PARTITION, hosts: [owner] }, ...known], true, owner)
  }

  // A machine has connected. Its id goes beside its partition if it has one, so a renamed alias finds
  // it later.
  async joined(host: HostKey, hostId: () => Promise<string | null>): Promise<void> {
    if (host === this.reservedFor) {
      this.reservedFor = null
      await this.save()
    }
    await this.learnId(host, hostId)
  }

  // The partition for a machine's tabs, asked before its first one opens. By the place it is
  // reached at, else by its id (a renamed ssh alias), else a new one; whichever it is, recorded.
  async resolve(host: HostKey, hostId: () => Promise<string | null>, connected: (host: string) => boolean): Promise<string> {
    const known = this.assignments.find((each) => each.hosts.includes(host))
    const knownUser = known && this.userOf(known, host, connected)
    if (known && !knownUser) return this.hold(host, known.partition)
    const id = known ? null : validHostId(await hostId())
    const same = id ? this.assignments.find((each) => each.hostId === id) : undefined
    const user = knownUser ?? (same && this.userOf(same, host, connected))
    // The same computer under its other name, let go of with tabs still open: they keep the partition,
    // and this one has another for this run, which is not recorded, so the next finds the first.
    if (user && !connected(user)) return this.hold(host, this.unused(machinePartition(host, null)))
    let partition: string
    if (same && !user) {
      same.hosts.push(host)
      partition = same.partition
    } else {
      // Two places giving one id at once (a copied VM, two aliases of a server) have a way out
      // each, so the second has a partition each too, from now on, and the id stays the first's.
      if (known) known.hosts = known.hosts.filter((each) => each !== host)
      const own = known || same ? null : id
      partition = this.unused(machinePartition(host, own))
      this.assignments.push({ partition, hosts: [host], ...(own ? { hostId: own } : {}) })
    }
    this.hold(host, partition)
    await this.save()
    return partition
  }

  private async learnId(host: HostKey, hostId: () => Promise<string | null>): Promise<void> {
    const known = this.assignments.find((each) => each.hosts.includes(host))
    if (!this.kept || !known || known.hostId) return
    const id = validHostId(await hostId())
    if (!id || known.hostId || !known.hosts.includes(host) || this.assignments.some((each) => each.hostId === id)) return
    known.hostId = id
    await this.save()
  }

  // The other machine that has the partition in this run, or was given it earlier and is connected
  // now: it may only not have opened a tab yet.
  private userOf(assignment: Assignment, host: HostKey, connected: (host: string) => boolean): string | undefined {
    for (const [other, partition] of this.held) if (other !== host && partition === assignment.partition) return other
    const at = assignment.hosts.indexOf(host)
    return assignment.hosts.slice(0, at === -1 ? undefined : at).find((other) => connected(other))
  }

  // The same computer (`hostId`, as `to` says it) goes from one name to another with its tabs open, and
  // its partition goes with them. Refused where the record does not say it is the same, or where `to`
  // has a partition of its own.
  handOver(from: HostKey, to: HostKey, hostId: string | null): boolean {
    const known = this.assignments.find((each) => each.hosts.includes(from))
    const own = this.assignments.find((each) => each.hosts.includes(to))
    const id = validHostId(hostId)
    if (!id || known?.hostId !== id || (own && own !== known) || this.held.has(to) || this.held.get(from) !== known.partition) return false
    this.held.delete(from)
    this.hold(to, known.partition)
    if (!own) {
      known.hosts.push(to)
      void this.save()
    }
    return true
  }

  // A machine let go of, with nothing open in its partition any more: the same computer under another
  // name may have it now.
  release(host: HostKey): void {
    this.held.delete(host)
  }

  private hold(host: HostKey, partition: string): string {
    this.held.set(host, partition)
    return partition
  }

  private unused(name: string): string {
    const taken = new Set(this.assignments.map((each) => each.partition))
    let partition = name
    for (let next = 2; taken.has(partition); next++) partition = `${name}-${next}`
    return partition
  }

  // Ends the record's writing as the browser ends: what is being written finishes, and an answer
  // that arrives later (a core saying which machine it is) is not written into a home being left.
  close(): Promise<void> {
    this.closed = true
    return this.writing
  }

  // A record that cannot be written costs the next run its answer, not this one its browser.
  private save(): Promise<void> {
    if (!this.kept || this.closed) return this.writing
    const text = JSON.stringify({ partitions: this.assignments.filter(({ partition }) => partition !== SHARED_PARTITION || this.reservedFor === null) }, null, 2)
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.tmp`
      await writeFile(temporary, text)
      await rename(temporary, this.file)
    }).catch((error: unknown) => console.error('[antumi] the browser partitions were not recorded', error))
    return this.writing
  }
}
