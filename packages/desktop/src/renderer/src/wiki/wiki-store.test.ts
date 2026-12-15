import { beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_WIKI_GLOBAL_SETTINGS, type RpcConnection, type WikiProjectSettings } from '@antumi/protocol'
import { useCore } from '../core-store'
import {
  fetchWikiPendingQueue,
  fetchWikiRevisions,
  handleWikiChanged,
  projectAutomationOverrideOf,
  resetWikiStore,
  resolveActiveWikiProject,
  syncWikiFromCore,
  useWikiStore
} from './wiki-store'

function makeProject(overrides: Partial<WikiProjectSettings> & Pick<WikiProjectSettings, 'repoKey' | 'projectPath' | 'enabled'>): WikiProjectSettings {
  return {
    model: null,
    density: null,
    writePolicy: null,
    autoMaintain: null,
    automationMode: null,
    consecutiveFailures: 0,
    autoPausedReason: null,
    autoRunsToday: 0,
    pageCount: 0,
    freshCount: 0,
    staleCount: 0,
    pendingDraftCount: 0,
    lastError: null,
    updatedAt: 1,
    ...overrides
  }
}

describe('wiki-store concurrency, multi-root resolution, and V1/V2 compatibility', () => {
  beforeEach(() => {
    resetWikiStore()
    useCore.setState({ rpc: null, chatSettings: null })
  })

  it('accumulates concurrent multi-repo wiki.changed events without dropping repoVersions', async () => {
    const deferred: Array<() => void> = []
    let settingsCalls = 0
    const rpc = {
      features: ['project-wiki', 'project-wiki-v2'],
      call: async (method: string) => {
        if (method === 'wiki.settings') {
          settingsCalls++
          await new Promise<void>((resolve) => { deferred.push(resolve) })
          return DEFAULT_WIKI_GLOBAL_SETTINGS
        }
        if (method === 'wiki.listProjects') return []
        if (method === 'wiki.availableAgents') return []
        throw new Error(`unexpected ${method}`)
      }
    } as unknown as RpcConnection

    useCore.setState({
      rpc,
      chatSettings: { wikiEnabled: true } as ReturnType<typeof useCore.getState>['chatSettings']
    })

    // Fire repoA change, then repoB change while repoA's sync is still in flight.
    handleWikiChanged(rpc, 'repo-a')
    await Promise.resolve()
    expect(settingsCalls).toBe(1)

    handleWikiChanged(rpc, 'repo-b')
    await Promise.resolve()

    // Release first (now superseded) sync -> must discard and let second sync run.
    deferred.shift()!()
    await new Promise((r) => setTimeout(r, 10))
    expect(settingsCalls).toBe(2)

    // Release second sync -> both repo-a and repo-b versions must increment!
    deferred.shift()!()
    await new Promise((r) => setTimeout(r, 10))

    const state = useWikiStore.getState()
    expect(state.loaded).toBe(true)
    expect(state.repoVersions['repo-a']).toBe(1)
    expect(state.repoVersions['repo-b']).toBe(1)
  })

  it('invalidates an in-flight sync when global wikiEnabled is turned off', async () => {
    let release!: () => void
    const rpc = {
      features: ['project-wiki', 'project-wiki-v2'],
      call: async (method: string) => {
        if (method === 'wiki.settings') {
          await new Promise<void>((resolve) => { release = resolve })
          return DEFAULT_WIKI_GLOBAL_SETTINGS
        }
        if (method === 'wiki.listProjects') {
          return [makeProject({ repoKey: '/repo-a', projectPath: '/repo-a', enabled: true })]
        }
        if (method === 'wiki.availableAgents') return ['claude']
        throw new Error(`unexpected ${method}`)
      }
    } as unknown as RpcConnection

    useCore.setState({
      rpc,
      chatSettings: { wikiEnabled: true } as ReturnType<typeof useCore.getState>['chatSettings']
    })

    const inFlight = syncWikiFromCore(rpc, true)
    await Promise.resolve()

    // Disable Wiki while the fetch is still in flight.
    await syncWikiFromCore(rpc, false)
    release()
    await inFlight

    // Stale response must NEVER repopulate projects or loaded=true after disabling.
    const state = useWikiStore.getState()
    expect(state.loaded).toBe(false)
    expect(state.projects).toEqual([])
  })

  it('resolves multi-root active project consistently and surfaces legacy automation overrides', () => {
    const pA = makeProject({ repoKey: '/work/a', projectPath: '/work/a', enabled: false })
    const pB = makeProject({ repoKey: '/work/b', projectPath: '/work/b', enabled: true, writePolicy: 'auto-fact', autoMaintain: 'on-edit' })
    const pC = makeProject({ repoKey: '/work/c', projectPath: '/work/c', enabled: true, autoMaintain: 'off' })

    // Multi-root workspace [A(off), B(on)] picks enabled B so StatusBar and WikiPanel always agree.
    expect(resolveActiveWikiProject([pA, pB, pC], ['/work/a', '/work/b'], null)?.repoKey).toBe('/work/b')
    // When no context root is enabled, falls back to root[0] for 1-click enablement.
    expect(resolveActiveWikiProject([pA, pC], ['/work/a'], null)?.repoKey).toBe('/work/a')
    // Explicit picker overrides context roots.
    expect(resolveActiveWikiProject([pA, pB, pC], ['/work/a', '/work/b'], '/work/c')?.repoKey).toBe('/work/c')

    // Legacy writePolicy/autoMaintain overrides map cleanly instead of showing 'inherit'.
    expect(projectAutomationOverrideOf(pA)).toBe('inherit')
    expect(projectAutomationOverrideOf(pB)).toBe('auto')
    expect(projectAutomationOverrideOf(pC)).toBe('manual')
    expect(projectAutomationOverrideOf({ ...pB, automationMode: 'review' })).toBe('review')
  })

  it('gates V2-only RPC helpers cleanly when connected to an older core without project-wiki-v2', async () => {
    let called = 0
    const v1Rpc = {
      features: ['project-wiki'],
      call: async () => {
        called++
        throw new Error('should not call V2 RPC on V1 core')
      }
    } as unknown as RpcConnection

    useCore.setState({ rpc: v1Rpc })
    expect(await fetchWikiPendingQueue('/repo')).toEqual([])
    expect(await fetchWikiRevisions('/repo', 'modules/core')).toEqual([])
    expect(called).toBe(0)
  })
})
