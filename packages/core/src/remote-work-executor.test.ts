import { describe, expect, it } from 'vitest'
import { RemoteWorkDispatch } from '@antumi/protocol'
import { checkRemoteDispatch } from './remote-work-executor'
import { Rejection } from './rejection'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`

// FR-03 (docs/PRD 跨主机智能体团队): the executor takes a dispatched work under its ref, once.
// Before it does, it checks the work against its own node: the peer is paired and not revoked, the
// agent the work names exists here, the repository the work is about exists here and is a git
// checkout, and the ref has not been taken already. A check that fails settles the work with the
// protocol's own reason, never the executor's path or detail (FR-07).
describe('remote work executor acceptance (FR-03)', () => {
  const dispatch = (fields: Partial<RemoteWorkDispatch> = {}): RemoteWorkDispatch => RemoteWorkDispatch.parse({
    squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'do it', capability: 'develop',
    agent: 'codex', repoPath: '/repo/delivery', ...fields
  })

  // The checks a test stands in: the peer's state, whether the agent exists here, and whether the
  // repo exists here and is git.
  const deps = (opts: {
    paired?: boolean
    agentExists?: boolean
    repoExists?: boolean
    repoIsGit?: boolean
  } = {}) => ({
    peerPaired: opts.paired ?? true,
    agentExists: opts.agentExists ?? true,
    repoExists: opts.repoExists ?? true,
    repoIsGit: opts.repoIsGit ?? true
  })

  it('accepts a dispatch whose peer, agent and repository all check out (FR-03)', () => {
    expect(() => checkRemoteDispatch(dispatch(), deps())).not.toThrow()
  })

  it('refuses a dispatch whose peer is not paired (FR-03)', () => {
    expect(() => checkRemoteDispatch(dispatch(), deps({ paired: false }))).toThrow(Rejection)
    try { checkRemoteDispatch(dispatch(), deps({ paired: false })) } catch (error) {
      expect((error as Rejection).reason).toBe('node-revoked')
    }
  })

  it('refuses a dispatch whose agent does not exist on this node (FR-03)', () => {
    expect(() => checkRemoteDispatch(dispatch(), deps({ agentExists: false }))).toThrow(Rejection)
    try { checkRemoteDispatch(dispatch(), deps({ agentExists: false })) } catch (error) {
      expect((error as Rejection).reason).toBe('agent-missing')
    }
  })

  it('refuses a dispatch whose repository does not exist on this node (FR-03)', () => {
    expect(() => checkRemoteDispatch(dispatch(), deps({ repoExists: false }))).toThrow(Rejection)
    try { checkRemoteDispatch(dispatch(), deps({ repoExists: false })) } catch (error) {
      expect((error as Rejection).reason).toBe('project-missing')
    }
  })

  it('refuses a dispatch whose repository is not a git checkout (FR-03)', () => {
    expect(() => checkRemoteDispatch(dispatch(), deps({ repoIsGit: false }))).toThrow(Rejection)
    try { checkRemoteDispatch(dispatch(), deps({ repoIsGit: false })) } catch (error) {
      expect((error as Rejection).reason).toBe('project-not-git')
    }
  })

  it('passes a dispatch with no agent or repository named, leaving them to the executor (FR-08)', () => {
    // An older dispatch carries no agent or repository; the executor falls back to its own judgement
    // and checks only the peer and the ref.
    const bare = dispatch({ agent: undefined, repoPath: undefined })
    expect(() => checkRemoteDispatch(bare, deps({ agentExists: false, repoExists: false }))).not.toThrow()
  })
})

// FR-03/HC-02: the executor declares its project paths via projects.list; paths are the only
// identity, so a missing repoPath is ambiguous when more than one project exists and a path outside
// the list is refused without echoing its detail.
describe('remote work project mapping (HC-02)', () => {
  const dispatch = (fields: Partial<RemoteWorkDispatch> = {}): RemoteWorkDispatch => RemoteWorkDispatch.parse({
    squadRunId: id(2), memberId: id(3), peerId: id(4), ref: 'r-1', instruction: 'do it', capability: 'develop',
    agent: 'codex', repoPath: '/repo/one', ...fields
  })
  const deps = (opts: { declaredProjects?: readonly string[]; repoClean?: boolean; repoExists?: boolean; repoIsGit?: boolean } = {}) => ({
    peerPaired: true, agentExists: true,
    repoExists: opts.repoExists ?? true,
    repoIsGit: opts.repoIsGit ?? true,
    declaredProjects: opts.declaredProjects ?? ['/repo/one', '/repo/two'],
    repoClean: opts.repoClean ?? true
  })
  const reason = (fn: () => unknown): string => {
    try { fn() } catch (error) { return (error as Rejection).reason }
    return 'no-error'
  }

  it('infers the single declared project when repoPath is omitted', () => {
    expect(checkRemoteDispatch(dispatch({ repoPath: undefined }), deps({ declaredProjects: ['/repo/one'] }))).toBe('/repo/one')
  })

  it('refuses an omitted repoPath when more than one project is declared', () => {
    expect(reason(() => checkRemoteDispatch(dispatch({ repoPath: undefined }), deps()))).toBe('project-ambiguous')
  })

  it('refuses a path outside the declared list without revealing path details', () => {
    expect(reason(() => checkRemoteDispatch(dispatch({ repoPath: '/repo/other' }), deps()))).toBe('project-missing')
  })

  it('refuses a declared checkout that has uncommitted files', () => {
    expect(reason(() => checkRemoteDispatch(dispatch(), deps({ repoClean: false })))).toBe('project-dirty')
  })

  it('checks existence and git status for the inferred path', () => {
    expect(reason(() => checkRemoteDispatch(dispatch({ repoPath: undefined }), deps({ declaredProjects: ['/repo/one'], repoExists: false })))).toBe('project-missing')
    expect(reason(() => checkRemoteDispatch(dispatch({ repoPath: undefined }), deps({ declaredProjects: ['/repo/one'], repoIsGit: false })))).toBe('project-not-git')
  })
})