import { afterEach, expect, it, vi } from 'vitest'
import { initialAgentCliStatus, type AgentCliStatus } from '@antumi/protocol'
import type { HostKey } from '../../shared/backend-location'

const core = vi.hoisted(() => ({ getState: vi.fn(), setState: vi.fn(), receivePlugins: vi.fn() }))
vi.mock('./core-store', () => ({ receivePlugins: core.receivePlugins }))
vi.mock('./hosts', async (load) => ({ ...await load<typeof import('./hosts')>(), coreOf: () => core }))

import { agentUpdateOffered, cliUpdates, checkMaintenanceUpdates, ignoreAgentUpdate, useMaintenanceUpdates } from './maintenance-updates'
import { TEST_HOST } from './test-host'
import { setHostPreference, useHostPreferences } from './host-preferences'
import { registerHost } from './hosts'

const SERVER: HostKey = 'ssh:dev@box'

afterEach(() => {
  vi.clearAllMocks()
  useMaintenanceUpdates.of(TEST_HOST).setState({ checking: false, error: null })
  setHostPreference(TEST_HOST, 'ignoredAgentUpdates', {})
})

it('hides just the ignored release for the same agent on the same host', () => {
  const codex: AgentCliStatus = { ...initialAgentCliStatus('codex'), availability: 'available', latestVersion: '0.173.0' }
  const pi: AgentCliStatus = { ...codex, agent: 'pi', latestVersion: '1.7.0' }
  registerHost(SERVER)
  ignoreAgentUpdate(TEST_HOST, codex.agent, '0.173.0')
  ignoreAgentUpdate(SERVER, pi.agent, '1.7.0')
  const here = useHostPreferences.of(TEST_HOST).getState().ignoredAgentUpdates
  const there = useHostPreferences.of(SERVER).getState().ignoredAgentUpdates

  expect(agentUpdateOffered(codex, here)).toBe(false)
  expect(agentUpdateOffered({ ...codex, latestVersion: '0.174.0' }, here)).toBe(true)
  expect(agentUpdateOffered(pi, here)).toBe(true)
  expect(agentUpdateOffered(codex, there)).toBe(true)
  expect(agentUpdateOffered(pi, there)).toBe(false)
})

it('offers and ignores a shared CLI once per host, preferring a running upgrade on an older core', () => {
  const workbuddy: AgentCliStatus = { ...initialAgentCliStatus('workbuddy'), availability: 'available', latestVersion: '2.0.0' }
  const codebuddy: AgentCliStatus = { ...workbuddy, agent: 'codebuddy' }
  const statuses = { codebuddy, workbuddy }
  expect(cliUpdates(statuses).size).toBe(1)
  expect(cliUpdates(statuses, { workbuddy: '2.0.0' }).size).toBe(0)
  ignoreAgentUpdate(TEST_HOST, 'workbuddy', '2.0.0')
  const ignored = useHostPreferences.of(TEST_HOST).getState().ignoredAgentUpdates
  expect(cliUpdates(statuses, ignored).size).toBe(0)
  expect(cliUpdates({ codebuddy: { ...codebuddy, latestVersion: '2.1.0' } }, ignored).size).toBe(1)
  const running: AgentCliStatus = { ...workbuddy, phase: 'running' }
  expect([...cliUpdates({ codebuddy, workbuddy: running }).values()]).toEqual([running])
  expect(cliUpdates({ codebuddy, workbuddy: running }, ignored).size).toBe(1)
})

it('uses feature negotiation and never calls a new method on an older core', async () => {
  const rpc = { features: [], call: vi.fn() }
  core.getState.mockReturnValue({ rpc })
  await checkMaintenanceUpdates(TEST_HOST)
  expect(rpc.call).not.toHaveBeenCalled()
})

it('checks both kinds, deduplicates in-flight requests and keeps errors local', async () => {
  let fail: (error: Error) => void = () => {}
  const plugins = new Promise<never>((_resolve, reject) => { fail = reject })
  const call = vi.fn((method: string) => method === 'plugins.checkUpdates' ? plugins : Promise.resolve([initialAgentCliStatus('codex')]))
  const rpc = { features: ['agent-cli-maintenance', 'plugin-update-check'], call }
  core.getState.mockReturnValue({ rpc, agentCli: {} })
  const first = checkMaintenanceUpdates(TEST_HOST)
  await checkMaintenanceUpdates(TEST_HOST)
  expect(call).toHaveBeenCalledTimes(2)
  expect(useMaintenanceUpdates.of(TEST_HOST).getState().checking).toBe(true)
  fail(new Error('offline'))
  await first
  expect(useMaintenanceUpdates.of(TEST_HOST).getState()).toEqual({ checking: false, error: 'offline' })
  expect(core.setState).toHaveBeenCalledTimes(1)
  expect(core.receivePlugins).not.toHaveBeenCalled()
})

it('discards replies from the previous backend without blocking a new backend check', async () => {
  let finish: (plugins: []) => void = () => {}
  const previous = new Promise<[]>((resolve) => { finish = resolve })
  const rpc = { features: ['plugin-update-check'], call: vi.fn(() => previous) }
  core.getState.mockReturnValue({ rpc })
  const checking = checkMaintenanceUpdates(TEST_HOST)
  const next = { features: ['plugin-update-check'], call: vi.fn(async () => []) }
  core.getState.mockReturnValue({ rpc: next })
  await checkMaintenanceUpdates(TEST_HOST, true)
  expect(next.call).toHaveBeenCalledWith('plugins.checkUpdates', { refresh: true })
  finish([])
  await checking
  expect(core.receivePlugins).toHaveBeenCalledTimes(1)
  expect(useMaintenanceUpdates.of(TEST_HOST).getState().checking).toBe(false)
})
