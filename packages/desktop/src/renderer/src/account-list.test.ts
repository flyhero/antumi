import { describe, expect, it, vi } from 'vitest'
import { AGENT_KINDS, accountsSupported, type AgentAccount, type AgentKind } from '@antumi/protocol'
import schema from '../../../../../docs/antumi-accounts-v1.schema.json'
import {
  ACCOUNT_LIST_KIND, ACCOUNT_LIST_VERSION, MAX_ACCOUNT_ROWS,
  accountListJSON, accountListStatus, destination, entryKey, exportableAccounts, readAccountFiles, readAccountList, type AccountListEntry
} from './account-list'

const email = 'alex@example.org'
const entry: AccountListEntry = { agent: 'codex', email, label: 'Studio' }
const account = (agent: AgentKind, fields: Partial<AgentAccount> = {}): AgentAccount => ({
  id: 'new', agent, email, label: null, signedIn: true, plan: null, createdAt: 0, ...fields
})
const file = (data: unknown) => new Blob([JSON.stringify(data)])
const bundle = (...accounts: unknown[]) => ({ kind: 'antumi-accounts', schemaVersion: 1, accounts })

describe('account list portability', () => {
  it('keeps the published schema in sync with the supported agents and format', () => {
    expect(schema.properties.kind.const).toBe(ACCOUNT_LIST_KIND)
    expect(schema.properties.schemaVersion.const).toBe(ACCOUNT_LIST_VERSION)
    expect(schema.properties.accounts.maxItems).toBe(MAX_ACCOUNT_ROWS)
    expect(schema.$defs.account.properties.agent.enum.toSorted()).toEqual(AGENT_KINDS.filter(accountsSupported).toSorted())
  })

  it('round-trips every multi-account agent, including names without an email and service variants', async () => {
    const agents = AGENT_KINDS.filter(accountsSupported)
    expect(agents).toContain('codex')
    expect(agents).toContain('claude')
    expect(agents).toContain('antigravity')
    const original = [
      ...agents.map((agent) => account(agent, { label: agent })),
      account('codebuddy', { email: null, edition: 'ioa', label: 'Team' }),
      account('trae', { site: 'intl' }),
      account('workbuddy', { edition: 'international' })
    ]
    const view = exportableAccounts(original)
    expect(view.entries).toHaveLength(original.length)
    expect(view.skipped).toBe(0)
    const json = accountListJSON(view.entries)
    expect(JSON.parse(json)).toEqual(bundle(...view.entries))
    const read = await readAccountList(new Blob([json]))
    expect(read).toEqual(view)
    if ('entries' in read) expect(accountListJSON(read.entries)).toEqual(json)
  })

  it('exports only public fields, omits default placeholders and never serializes login state', () => {
    const source = {
      ...account('codex', { id: 'private-id', label: 'Studio', plan: 'private-plan', authState: 'signed-in', loginNote: 'private-note' }),
      token: { secret: 'private' }, apiKey: 'private', password: 'private', metadata: 'private'
    }
    const view = exportableAccounts([source, account('codex', { email: null }), account('codex', { email: 'bad' }), account('dsh')])
    expect(view).toEqual({ entries: [entry], duplicates: 0, skipped: 3 })
    expect(JSON.parse(accountListJSON(view.entries))).toEqual(bundle(entry))
    const unfiltered = { ...entry, token: 'private' }
    expect(() => accountListJSON([unfiltered])).toThrow()
    expect(() => accountListJSON([])).toThrow()
  })

  it('keeps services, sites and editions separate and deduplicates email case and default routes', async () => {
    const data = bundle(
      { ...entry, email: ' alex@example.org ', label: ' Studio ' }, { ...entry, email: 'ALEX@example.org', label: 'Next' },
      { agent: 'claude', email }, { agent: 'trae', email }, { agent: 'trae', site: 'cn', email },
      { agent: 'trae', site: 'intl', email }, { agent: 'codebuddy', edition: 'china', email },
      { agent: 'codebuddy', edition: 'international', email }
    )
    const result = await readAccountList(new Blob(['\uFEFF', JSON.stringify(data)]))
    expect(result).toMatchObject({ duplicates: 2, skipped: 0 })
    if ('error' in result) throw Error('unexpected import error')
    expect(result.entries).toHaveLength(6)
    expect(result.entries[0]).toEqual(entry)
    expect(new Set(result.entries.map(entryKey)).size).toBe(6)
    expect(destination({ agent: 'trae' })).toEqual({ agent: 'trae', site: 'cn' })
    expect(destination({ agent: 'codex' })).toEqual({ agent: 'codex' })
  })

  it('reads the original unversioned Antigravity list without guessing other agents', async () => {
    expect(await readAccountList(file({ accounts: [{ email, label: 'Demo' }] }))).toEqual({
      entries: [{ agent: 'antigravity', email, label: 'Demo' }], duplicates: 0, skipped: 0
    })
    expect(await readAccountList(file({ accounts: [entry] }))).toEqual({ error: 'entry', row: 1 })
    expect(await readAccountList(file({ accounts: [{ email, token: 'ignore' }] }))).toEqual({ error: 'entry', row: 1 })
  })

  it('rejects other document kinds, unknown versions, invalid agents and mismatched site or edition', async () => {
    expect(await readAccountList(file({ ...bundle(entry), schemaVersion: 2 }))).toEqual({ error: 'version' })
    for (const raw of [null, [], {}, bundle(), { ...bundle(entry), kind: 'antumi-config' }, { ...bundle(entry), extra: 1 }]) {
      expect(await readAccountList(file(raw))).toEqual({ error: 'format' })
    }
    for (const row of [null, {}, 'text', { agent: 'codex' }, { email }, { agent: 'dsh', email }, { agent: 'invalid', email },
      { ...entry, site: 'intl' }, { ...entry, edition: 'china' }, { agent: 'trae', email, site: 'fake' },
      { agent: 'workbuddy', email, edition: 'ioa' }, { ...entry, email: 'invalid' }, { ...entry, label: ' ' },
      { ...entry, label: 'a'.repeat(61) }, { ...entry, label: 'a\nb' }, { ...entry, label: 'a\u202Eb' }]) {
      expect(await readAccountList(file(bundle(entry, row)))).toEqual({ error: 'entry', row: 2 })
    }
  })

  it('rejects even a duplicate containing secrets and never echoes errors or a file path', async () => {
    for (const key of ['token', 'access_token', 'refresh_token', 'password', 'apiKey', 'signedIn', 'credentials', '__proto__', 'other']) {
      expect(await readAccountList(file(bundle(entry, { ...entry, [key]: 'not-for-display' })))).toEqual({ error: 'entry', row: 2 })
    }
    expect(await readAccountList(new Blob(['{"secret":"not-for-display"']))).toEqual({ error: 'format' })
    expect(await readAccountList(new Blob([new Uint8Array([0xff])]))).toEqual({ error: 'read' })
    const failed = file(entry)
    vi.spyOn(failed, 'arrayBuffer').mockRejectedValue(new Error('private path'))
    expect(await readAccountList(failed)).toEqual({ error: 'read' })
  })

  it('limits file size before reading and row count before deduplication', async () => {
    const big = new Blob(['x'.repeat(4 * 1024 * 1024 + 1)])
    const read = vi.spyOn(big, 'arrayBuffer')
    expect(await readAccountList(big)).toEqual({ error: 'size' })
    expect(read).not.toHaveBeenCalled()
    const tooMany = Array(501).fill(entry)
    expect(await readAccountList(file(bundle(...tooMany)))).toEqual({ error: 'format' })
    expect(await readAccountList(file(tooMany), { agent: 'codex' })).toEqual({ error: 'format' })
    expect(() => accountListJSON(tooMany)).toThrow()
    expect(await readAccountList(file(bundle(...Array(500).fill(entry))))).toEqual({ entries: [entry], duplicates: 499, skipped: 0 })
  })
})

describe('batch import and merging', () => {
  it('merges several documents, keeps the first name and can append a second platform', async () => {
    const first = await readAccountFiles([file({ email, name: 'Studio' }), file([{ email }, { email: '' }])], { agent: 'codex' })
    expect(first).toEqual({ entries: [entry], duplicates: 1, skipped: 1 })
    if ('error' in first) throw Error('unexpected import error')
    const next = await readAccountFiles([file([{ email }])], { agent: 'antigravity' }, first)
    expect(next).toEqual({ entries: [entry, { agent: 'antigravity', email }], duplicates: 1, skipped: 1 })
    expect(first.entries).toEqual([entry])
  })

  it('keeps previous results untouched on a bad file and limits the entire selection', async () => {
    const previous = { entries: [entry], duplicates: 0, skipped: 0 }
    const ok = file(bundle({ agent: 'claude', email }))
    const bad = file(bundle(entry, { ...entry, password: 'private' }))
    expect(await readAccountFiles([ok, bad], undefined, previous)).toEqual({ error: 'entry', row: 2, fileNumber: 2 })
    expect(previous.entries).toEqual([entry])
    expect(await readAccountFiles([file(bundle(...Array(500).fill(entry)))], undefined, previous)).toEqual({ error: 'limit' })
    expect(await readAccountFiles([new Blob(['x'.repeat(4 * 1024 * 1024)]), ok])).toEqual({ error: 'size' })
  })
})

describe('Cockpit Tools compatibility', () => {
  it('requires a chosen service, uses only explicit identity fields, and converts to a standard list', async () => {
    const data = file([
      { email, account_name: 'Studio', tokens: { nested: 'private' }, notes: 'private', agent: 'claude', site: 'other' },
      { email: 'ALEX@example.org', name: 'Other' }, { name: 'no email', token: 'private' }, null,
      { email: 'work@example.org', name: 'Work', password: 'private' }
    ])
    expect(await readAccountList(data)).toEqual({ error: 'format' })
    const result = await readAccountList(data, { agent: 'codex' })
    expect(result).toEqual({ entries: [entry, { agent: 'codex', email: 'work@example.org', label: 'Work' }], duplicates: 1, skipped: 2 })
    if ('error' in result) throw Error('unexpected import error')
    const portable = accountListJSON(result.entries)
    expect(portable).not.toContain('private')
    expect(await readAccountList(new Blob([portable]))).toEqual({ entries: result.entries, duplicates: 0, skipped: 0 })
  })

  it('reads single records, respects the chosen edition and ignores unsafe names or nested identities', async () => {
    for (const field of ['nickname', 'display_name', 'label', 'name']) {
      const source = { agent: 'codebuddy', edition: 'china' } as const
      expect(await readAccountList(file({ email, [field]: 'Team', edition: 'ioa' }), source)).toEqual({
        entries: [{ ...source, email, label: 'Team' }], duplicates: 0, skipped: 0
      })
    }
    expect(await readAccountList(file({ email, name: 'bad\u202E' }), { agent: 'antigravity' })).toEqual({
      entries: [{ agent: 'antigravity', email }], duplicates: 0, skipped: 0
    })
    expect(await readAccountList(file({ profile: { email } }), { agent: 'codex' })).toEqual({ error: 'noEmail' })
  })
})

describe('interactive sign-in and label application', () => {
  it('keeps providers isolated even for identical IDs and email addresses', () => {
    expect(accountListStatus(entry, [account('claude')], 'new')).toEqual({ state: 'ready' })
    expect(accountListStatus(entry, [account('codex', { email: 'ALEX@EXAMPLE.ORG', signedIn: false })])).toEqual({ state: 'existing' })
    expect(accountListStatus({ agent: 'trae', site: 'cn', email }, [account('trae', { site: 'intl' })])).toEqual({ state: 'ready' })
    expect(accountListStatus({ agent: 'trae', site: 'cn', email }, [account('trae')])).toEqual({ state: 'existing' })
    expect(accountListStatus({ agent: 'trae', site: 'intl', email }, [account('trae')])).toEqual({ state: 'ready' })
    expect(accountListStatus({ agent: 'codebuddy', edition: 'ioa', email }, [account('codebuddy')], 'new')).toEqual({ state: 'mismatch' })
    expect(accountListStatus(entry, [account('codex', { email: null, signedIn: false })], 'new')).toEqual({ state: 'unconfirmed' })
    expect(accountListStatus(entry, [], 'cancelled')).toEqual({ state: 'ready' })
  })

  it('requires a confirmed new identity before offering a name, even with a cached email', () => {
    for (const authState of ['checking', 'failed', 'signed-out'] as const) {
      expect(accountListStatus(entry, [account('codex', { authState })], 'new')).toEqual({ state: 'existing' })
    }
    expect(accountListStatus(entry, [account('codex', { email: 'ALEX@example.org', authState: 'signed-in' })], 'new')).toEqual({ state: 'added', nameTarget: 'new' })
    expect(accountListStatus(entry, [account('codex')], 'elsewhere')).toEqual({ state: 'existing' })
    expect(accountListStatus(entry, [account('codex', { label: 'Keep' })], 'new')).toEqual({ state: 'added', nameTarget: null })
    expect(accountListStatus(entry, [account('codex', { email: 'different@example.org' })], 'new')).toEqual({ state: 'mismatch' })
    const named = { agent: 'codebuddy', edition: 'ioa', label: 'Team' } as const
    expect(accountListStatus(named, [account('codebuddy', { email: null, edition: 'ioa' })], 'new')).toEqual({ state: 'added', nameTarget: 'new' })
    expect(accountListStatus(named, [account('codebuddy', { email: null, edition: 'china' })], 'new')).toEqual({ state: 'mismatch' })
  })

  it('reuses only the signed-out browser account created for this entry and edition', () => {
    const target = { agent: 'workbuddy', edition: 'china', label: 'Office' } as const
    const slot = account('workbuddy', { email: null, signedIn: false, edition: 'china' })
    expect(accountListStatus(target, [slot], 'new')).toEqual({ state: 'retryBrowser', id: 'new' })
    expect(accountListStatus(target, [slot])).toEqual({ state: 'ready' })
    expect(accountListStatus(target, [{ ...slot, edition: 'international' }], 'new')).toEqual({ state: 'unconfirmed' })
    expect(accountListStatus(target, [{ ...slot, authState: 'checking' }], 'new')).toEqual({ state: 'unconfirmed' })
  })

  it('does not offer another account or a rename when a successful login omits the expected email', () => {
    const added = account('workbuddy', { email: null, edition: 'china' })
    expect(accountListStatus({ agent: 'workbuddy', email, label: 'Office' }, [added], 'new')).toEqual({ state: 'emailUnknown' })
  })

  it('stops offering another login if the requested account appeared separately during sign-in', () => {
    const wrong = account('codex', { email: 'other@example.org' })
    const existing = account('codex', { id: 'other' })
    expect(accountListStatus(entry, [wrong, existing], 'new')).toEqual({ state: 'existing' })
  })
})
