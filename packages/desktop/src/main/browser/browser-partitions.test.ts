import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { machinePartition, SHARED_PARTITION } from './browser-machine'
import { BrowserPartitions } from './browser-partitions'

const ID = 'aaaaaaaa-6a4c-4a6e-9d55-0d1f5c7f3c11'
const says = (id: string | null) => async () => id
const alone = () => false

let dir: string
let file: string
const load = (owner: HostKey) => BrowserPartitions.load(file, owner)
// With the owner of the shared partition connected.
const start = async (owner: HostKey = 'local') => {
  const partitions = await load(owner)
  await partitions.joined(owner, says(null))
  return partitions
}
const recorded = async (): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'antumi-partitions-'))
  file = join(dir, 'browser-partitions.json')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

describe('the shared partition', () => {
  it('is this machine\'s on a fresh install, recorded as it connects', async () => {
    const partitions = await start()
    expect(await recorded()).toEqual({ partitions: [{ partition: SHARED_PARTITION, hosts: ['local'] }] })
    const ask = vi.fn(says(ID))
    expect(await partitions.resolve('local', ask, alone)).toBe(SHARED_PARTITION)
    expect(ask).not.toHaveBeenCalled()
  })

  it('is the server\'s the app was on, and stays so whoever is named next', async () => {
    await start('ssh:box')
    const next = await start('local')
    expect(await next.resolve('local', says(null), alone)).toBe(machinePartition('local', null))
    expect(await next.resolve('ssh:box', says(null), alone)).toBe(SHARED_PARTITION)
  })

  it('is kept for a server that has not come up, and recorded as its once it has', async () => {
    const partitions = await load('ssh:box')
    await partitions.joined('local', says(null))
    expect(await partitions.resolve('local', says(null), alone)).toBe(machinePartition('local', null))
    // This machine's own is on record, the shared one not.
    expect(await recorded()).toEqual({ partitions: [{ partition: machinePartition('local', null), hosts: ['local'] }] })
    const next = await load('ssh:box')
    expect(await next.resolve('local', says(ID), alone)).toBe(machinePartition('local', null))
    await next.joined('ssh:box', says(ID))
    expect(await next.resolve('ssh:box', says(ID), alone)).toBe(SHARED_PARTITION)
    expect(await recorded()).toEqual({ partitions: [{ partition: SHARED_PARTITION, hosts: ['ssh:box'], hostId: ID }, { partition: machinePartition('local', null), hosts: ['local'] }] })
  })
})

describe('a machine\'s partition', () => {
  it('is the same after a restart', async () => {
    const first = await start()
    const named = await first.resolve('ssh:a', says(ID), alone)
    const unnamed = await first.resolve('ssh:b', says(null), alone)
    expect(named).toBe(machinePartition('ssh:a', ID))
    const next = await start()
    // Known by its place: what its core says now, or that it says nothing, changes nothing.
    expect(await next.resolve('ssh:a', says(null), alone)).toBe(named)
    expect(await next.resolve('ssh:b', says(null), alone)).toBe(unnamed)
  })

  it('stays when its core gains an id, which then finds it under another alias', async () => {
    const before = await (await start()).resolve('ssh:a', says(null), alone)
    const upgraded = await start()
    await upgraded.joined('ssh:a', says(ID))
    expect(await upgraded.resolve('ssh:a', says(ID), alone)).toBe(before)
    expect(await (await start()).resolve('ssh:renamed', says(ID), alone)).toBe(before)
    // The new name is on record too.
    expect(await (await start()).resolve('ssh:renamed', says(null), alone)).toBe(before)
    expect(await recorded()).toMatchObject({ partitions: [{}, { partition: before, hosts: ['ssh:a', 'ssh:renamed'], hostId: ID }] })
  })

  it('is its own for a second place giving the same id at once, for good, without the id', async () => {
    const partitions = await start()
    const both = (host: string) => host === 'ssh:a' || host === 'ssh:copy'
    const [first, second] = await Promise.all([partitions.resolve('ssh:a', says(ID), both), partitions.resolve('ssh:copy', says(ID), both)])
    expect(first).toBe(machinePartition('ssh:a', ID))
    expect(second).toBe(machinePartition('ssh:copy', null))
    await partitions.joined('ssh:copy', says(ID))
    expect(await recorded()).toEqual({ partitions: [
      { partition: SHARED_PARTITION, hosts: ['local'] },
      { partition: first, hosts: ['ssh:a'], hostId: ID },
      { partition: second, hosts: ['ssh:copy'] }
    ] })
    expect(await (await start()).resolve('ssh:copy', says(ID), alone)).toBe(second)
  })

  it('is left to the place that had it first once two that shared it are connected together', async () => {
    const partitions = await start()
    const first = await partitions.resolve('ssh:a', says(ID), alone)
    expect(await (await start()).resolve('ssh:copy', says(ID), alone)).toBe(first)
    const both = await start()
    const connected = (host: string) => host === 'ssh:a' || host === 'ssh:copy'
    // The copy opens a tab first, and still does not take it.
    const own = await both.resolve('ssh:copy', says(ID), connected)
    expect(own).not.toBe(first)
    expect(await both.resolve('ssh:a', says(ID), connected)).toBe(first)
    expect(await (await start()).resolve('ssh:copy', says(ID), alone)).toBe(own)
  })
})

describe('one computer under two names', () => {
  const only = (host: string) => (each: string) => each === host

  it('has one partition, whichever name is connected, once the first has let go of it', async () => {
    const partitions = await start()
    const first = await partitions.resolve('ssh:a', says(ID), only('ssh:a'))
    partitions.release('ssh:a')
    expect(await partitions.resolve('ssh:b', says(ID), only('ssh:b'))).toBe(first)
    partitions.release('ssh:b')
    expect(await partitions.resolve('ssh:a', says(ID), only('ssh:a'))).toBe(first)
  })

  it('leaves it to the tabs the first still has open, for this run alone', async () => {
    const partitions = await start()
    const first = await partitions.resolve('ssh:a', says(ID), only('ssh:a'))
    const before = await recorded()
    const own = await partitions.resolve('ssh:b', says(ID), only('ssh:b'))
    expect(own).not.toBe(first)
    // Its tabs may be open in that by the time the first's are gone.
    partitions.release('ssh:a')
    expect(await recorded()).toEqual(before)
    const next = await start()
    expect(await next.resolve('ssh:b', says(ID), only('ssh:b'))).toBe(first)
    // The same for a name already on record beside the first.
    const again = await start()
    await again.resolve('ssh:a', says(ID), only('ssh:a'))
    expect(await again.resolve('ssh:b', says(ID), only('ssh:b'))).toBe(own)
    expect(await (await start()).resolve('ssh:b', says(ID), only('ssh:b'))).toBe(first)
  })
})

describe('a record that cannot be read', () => {
  it.each(['{not json', '{"partitions":[{"partition":"persist:antumi-plugin-x","hosts":["local"]}]}', '{"partitions":[{"partition":"persist:antumi-browser","hosts":["local"]},{"partition":"persist:antumi-browser-a","hosts":["local"]}]}'])('gives nobody the shared partition and is left as it is: %s', async (text) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await writeFile(file, text)
    const partitions = await start()
    expect(await partitions.resolve('local', says(ID), alone)).toBe(machinePartition('local', ID))
    expect(await partitions.resolve('ssh:b', says(null), alone)).toBe(machinePartition('ssh:b', null))
    expect(await readFile(file, 'utf8')).toBe(text)
    expect(logged).toHaveBeenCalledOnce()
  })
})

it('does not stop the browser when the record cannot be written', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  await mkdir(`${file}.tmp`)
  const partitions = await start()
  expect(await partitions.resolve('local', says(null), alone)).toBe(SHARED_PARTITION)
  expect(await partitions.resolve('ssh:a', says(ID), alone)).toBe(machinePartition('ssh:a', ID))
  expect(logged).toHaveBeenCalled()
  expect(existsSync(file)).toBe(false)
})

it('writes nothing once closed, and still answers', async () => {
  const partitions = await start()
  const before = await readFile(file, 'utf8')
  await partitions.close()
  expect(await partitions.resolve('ssh:a', says(ID), alone)).toBe(machinePartition('ssh:a', ID))
  await partitions.close()
  expect(await readFile(file, 'utf8')).toBe(before)
})
