import { describe, expect, it } from 'vitest'
import type { HostKey } from '../../shared/backend-location'
import { hostMarks, type HeadingMark, type MarkedGroup, type RowMark } from './host-marks'
import type { Preferences } from './preferences'

const HERE: HostKey = 'local'
const BOX: HostKey = 'ssh:dev@box'
const NAS: HostKey = 'ssh:dev@nas'

type Case = {
  title: string
  listed: HostKey[]
  by: Preferences['conversationGroup']
  group: MarkedGroup | null
  lost?: HostKey
  heading: HeadingMark
  rows: Partial<Record<HostKey, RowMark>>
}

const project = (...hosts: HostKey[]): MarkedGroup => ({ hosts, project: '/code/app' })
const computer = (host: HostKey): MarkedGroup => ({ hosts: [host], host })

const cases: Case[] = [
  { title: 'one computer, in a flat list', listed: [HERE], by: 'none', group: null, heading: null, rows: { [HERE]: null } },
  { title: 'one computer, not this one', listed: [BOX], by: 'none', group: null, heading: null, rows: { [BOX]: null } },
  { title: 'one computer, by project', listed: [BOX], by: 'project', group: project(BOX), heading: null, rows: { [BOX]: null } },
  { title: 'one computer out of reach', listed: [HERE], by: 'none', group: null, lost: HERE, heading: null, rows: { [HERE]: null } },

  { title: 'this one and another, flat', listed: [HERE, BOX], by: 'none', group: null, heading: null, rows: { [HERE]: null, [BOX]: 'name' } },
  { title: 'this one and another, by agent', listed: [HERE, BOX], by: 'agent', group: { hosts: [HERE, BOX] }, heading: null, rows: { [HERE]: null, [BOX]: 'name' } },
  { title: 'this one and another, by month', listed: [HERE, BOX], by: 'month', group: { hosts: [HERE, BOX] }, heading: null, rows: { [HERE]: null, [BOX]: 'name' } },
  { title: 'by computer, under this one', listed: [HERE, BOX], by: 'host', group: computer(HERE), heading: null, rows: { [HERE]: null } },
  { title: 'by computer, under the other', listed: [HERE, BOX], by: 'host', group: computer(BOX), heading: null, rows: { [BOX]: null } },
  { title: 'by computer, under what is of none', listed: [HERE, BOX], by: 'host', group: { hosts: [HERE, BOX] }, heading: null, rows: { [HERE]: null, [BOX]: 'name' } },
  { title: 'a project of this one', listed: [HERE, BOX], by: 'project', group: project(HERE), heading: null, rows: { [HERE]: null } },
  { title: 'a project of the other', listed: [HERE, BOX], by: 'project', group: project(BOX), heading: 'name', rows: { [BOX]: null } },
  { title: 'a project on both', listed: [HERE, BOX], by: 'project', group: project(HERE, BOX), heading: 'hosts', rows: { [HERE]: null, [BOX]: 'name' } },
  { title: 'by project, of no project', listed: [HERE, BOX], by: 'project', group: { hosts: [BOX], project: null }, heading: null, rows: { [BOX]: 'name' } },

  { title: 'two others, flat', listed: [BOX, NAS], by: 'none', group: null, heading: null, rows: { [BOX]: 'name', [NAS]: 'name' } },
  { title: 'two others, a project of one', listed: [BOX, NAS], by: 'project', group: project(NAS), heading: 'name', rows: { [NAS]: null } },
  { title: 'two others, a project on both', listed: [BOX, NAS], by: 'project', group: project(BOX, NAS), heading: 'hosts', rows: { [BOX]: 'name', [NAS]: 'name' } },

  { title: 'this one out of reach, flat', listed: [HERE, BOX], by: 'none', group: null, lost: HERE, heading: null, rows: { [HERE]: 'state', [BOX]: 'name' } },
  { title: 'by computer, under one out of reach', listed: [HERE, BOX], by: 'host', group: computer(BOX), lost: BOX, heading: 'state', rows: { [BOX]: null } },
  { title: 'a project of this one, out of reach', listed: [HERE, BOX], by: 'project', group: project(HERE), lost: HERE, heading: 'state', rows: { [HERE]: null } }
]

describe('where a list names a computer', () => {
  it.each(cases)('$title', ({ listed, by, group, lost, heading, rows }) => {
    const marks = hostMarks({ listed, interrupted: (host) => host === lost }, by, group)
    expect(marks.heading).toBe(heading)
    for (const host of listed.filter((each) => each in rows)) expect(marks.row(host)).toBe(rows[host])
  })
})
