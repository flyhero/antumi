import { expect, it } from 'vitest'
import { readNotice } from './notice'

const connected = (host: unknown) => host === 'local' || host === 'ssh:a' ? host : null
const said = { title: 'Done', body: 'x' }
const target = { kind: 'task', id: 't1' }

it('leads a click to the host the notice is of', () => {
  expect(readNotice('ssh:a', { ...said, target }, connected)).toEqual({ ...said, click: { host: 'ssh:a', target } })
  expect(readNotice('local', { ...said, target }, connected)).toEqual({ ...said, click: { host: 'local', target } })
})

it('refuses one of a host the app is not on', () => {
  for (const host of ['ssh:b', '', null, undefined, {}]) expect(readNotice(host, { ...said, target }, connected)).toBeNull()
  expect(readNotice('local', { title: 1 }, connected)).toBeNull()
})
