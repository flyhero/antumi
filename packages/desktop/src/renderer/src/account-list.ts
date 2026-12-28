import { z } from 'zod'
import { AgentKind, accountAuthState, accountsSupported, agentDescriptor, type AgentAccount } from '@antumi/protocol'

export const ACCOUNT_LIST_KIND = 'antumi-accounts'
export const ACCOUNT_LIST_VERSION = 1
export const MAX_ACCOUNT_ROWS = 500
const MAX_BYTES = 4 * 1024 * 1024
const Email = z.string().trim().pipe(z.email().max(254))
const Label = z.string().trim().min(1).max(60).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
const Entry = z.strictObject({
  agent: AgentKind.refine(accountsSupported),
  email: Email.optional(),
  label: Label.optional(),
  site: z.string().optional(),
  edition: z.string().optional()
}).refine(({ agent, email, label, site, edition }) => {
  const descriptor = agentDescriptor(agent)
  return Boolean(email || label)
    && (site === undefined || descriptor.accountSites?.some((each) => each.id === site) === true)
    && (edition === undefined || descriptor.accountKeys?.editions.some((each) => each.id === edition) === true)
})
const Rows = z.array(z.unknown()).min(1).max(MAX_ACCOUNT_ROWS)
const Bundle = z.strictObject({
  kind: z.literal(ACCOUNT_LIST_KIND),
  schemaVersion: z.literal(ACCOUNT_LIST_VERSION),
  accounts: Rows
})
const Legacy = z.strictObject({ accounts: Rows })
const LegacyEntry = z.strictObject({ email: Email, label: Label.optional() })
const CockpitIdentity = z.object({
  email: Email,
  account_name: Label.optional().catch(undefined),
  display_name: Label.optional().catch(undefined),
  nickname: Label.optional().catch(undefined),
  name: Label.optional().catch(undefined),
  label: Label.optional().catch(undefined)
})

export type AccountListEntry = z.infer<typeof Entry>
export type AccountDestination = Pick<AccountListEntry, 'agent' | 'site' | 'edition'>
export type AccountPreview = { entries: AccountListEntry[]; duplicates: number; skipped: number }
export type AccountListError = (
  | { error: 'size' | 'read' | 'format' | 'version' | 'noEmail' | 'limit' }
  | { error: 'entry'; row: number }
) & { fileNumber?: number }
export type AccountListResult = AccountPreview | AccountListError

// Use the same defaults as the account forms. Identical addresses at different services stay separate.
export function destination({ agent, site, edition }: AccountDestination): AccountDestination {
  const descriptor = agentDescriptor(agent)
  const chosenSite = site ?? descriptor.accountSites?.[0]?.id
  const chosenEdition = edition ?? descriptor.accountKeys?.editions[0]?.id
  return { agent, ...(chosenSite && { site: chosenSite }), ...(chosenEdition && { edition: chosenEdition }) }
}

export function entryKey(entry: AccountListEntry): string {
  const { agent, site, edition } = destination(entry)
  return JSON.stringify([agent, site, edition, entry.email?.trim().toLowerCase(), entry.email ? null : entry.label])
}

function preview(rows: AccountListEntry[], skipped = 0): AccountPreview {
  const seen = new Set<string>()
  const entries = rows.filter((entry) => {
    const key = entryKey(entry)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { entries, duplicates: rows.length - entries.length, skipped }
}

// Never serialize the account object itself, even on hosts that provide more fields than we know.
export function exportableAccounts(accounts: readonly AgentAccount[]): AccountPreview {
  const rows: AccountListEntry[] = []
  for (const account of accounts) {
    const email = Email.safeParse(account.email).data
    const label = Label.safeParse(account.label).data
    const row = Entry.safeParse({
      agent: account.agent, ...(email && { email }), ...(label && { label }),
      ...(account.site && { site: account.site }), ...(account.edition && { edition: account.edition })
    })
    if (row.success) rows.push(row.data)
  }
  return preview(rows, accounts.length - rows.length)
}

export function accountListJSON(entries: readonly AccountListEntry[]): string {
  const accounts = z.array(Entry).min(1).max(MAX_ACCOUNT_ROWS).parse(entries)
  return JSON.stringify({ kind: ACCOUNT_LIST_KIND, schemaVersion: ACCOUNT_LIST_VERSION, accounts }, null, 2) + '\n'
}

// Cockpit Tools uses one platform per export. Only top-level public identity fields are portable.
// Never descend into authentication data, send the source document to core, or echo parser errors.
function cockpitPreview(raw: unknown, target: AccountDestination): AccountListResult {
  const rows: unknown[] = Array.isArray(raw) ? raw : [raw]
  if (!rows.length || rows.length > MAX_ACCOUNT_ROWS) return { error: 'format' }
  const entries: AccountListEntry[] = []
  for (const row of rows) {
    const identity = CockpitIdentity.safeParse(row)
    if (!identity.success) continue
    const { email, account_name, display_name, nickname, name, label } = identity.data
    const title = account_name ?? display_name ?? nickname ?? name ?? label
    entries.push({ ...destination(target), email, ...(title && { label: title }) })
  }
  return entries.length ? preview(entries, rows.length - entries.length) : { error: 'noEmail' }
}

export async function readAccountList(file: Blob, source?: AccountDestination): Promise<AccountListResult> {
  if (file.size > MAX_BYTES) return { error: 'size' }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  } catch {
    return { error: 'read' }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { error: 'format' }
  }
  if (source) return cockpitPreview(raw, source)
  if (raw && typeof raw === 'object' && 'kind' in raw && raw.kind === ACCOUNT_LIST_KIND
    && 'schemaVersion' in raw && raw.schemaVersion !== ACCOUNT_LIST_VERSION) return { error: 'version' }
  const bundle = Bundle.safeParse(raw)
  const list = bundle.success ? bundle : Legacy.safeParse(raw)
  if (!list.success) return { error: 'format' }
  const rows: AccountListEntry[] = []
  for (const [index, value] of list.data.accounts.entries()) {
    if (bundle.success) {
      const entry = Entry.safeParse(value)
      if (!entry.success) return { error: 'entry', row: index + 1 }
      rows.push(entry.data)
    } else {
      // The original, unversioned checklist had a single destination.
      const entry = LegacyEntry.safeParse(value)
      if (!entry.success) return { error: 'entry', row: index + 1 }
      rows.push({ agent: 'antigravity', ...entry.data })
    }
  }
  return preview(rows)
}

// An invalid file never partly replaces the reviewed rows. File names and paths stay out of errors.
export async function readAccountFiles(files: readonly Blob[], source?: AccountDestination, previous?: AccountPreview): Promise<AccountListResult> {
  if (!files.length || files.length > MAX_ACCOUNT_ROWS) return { error: 'limit' }
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) return { error: 'size' }
  const entries = previous?.entries.slice() ?? []
  let duplicates = previous?.duplicates ?? 0
  let skipped = previous?.skipped ?? 0
  for (const [index, file] of files.entries()) {
    const data = await readAccountList(file, source)
    if ('error' in data) return files.length === 1 ? data : { ...data, fileNumber: index + 1 }
    entries.push(...data.entries)
    duplicates += data.duplicates
    skipped += data.skipped
    if (entries.length + duplicates + skipped > MAX_ACCOUNT_ROWS) return { error: 'limit' }
  }
  const merged = preview(entries, skipped)
  return { ...merged, duplicates: duplicates + merged.duplicates }
}

export function accountListStatus(entry: AccountListEntry, accounts: readonly AgentAccount[], addedId?: string) {
  const added = addedId ? accounts.find((each) => each.agent === entry.agent && each.id === addedId) : undefined
  const { site, edition } = destination(entry)
  const sameService = (account: AgentAccount) => {
    if (account.agent !== entry.agent) return false
    const route = destination({ agent: account.agent, site: account.site ?? undefined, edition: account.edition ?? undefined })
    return route.site === site && route.edition === edition
  }
  const matches = (account: AgentAccount) => entry.email
    ? account.email?.trim().toLowerCase() === entry.email.toLowerCase()
    : account.label === entry.label
  const confirmed = added?.signedIn && accountAuthState(added) === 'signed-in'
  if (confirmed && sameService(added) && (!entry.email || matches(added))) {
    return { state: 'added', nameTarget: !added.label && entry.label ? added.id : null } as const
  }
  if (accounts.some((each) => sameService(each) && matches(each))) return { state: 'existing' } as const
  if (confirmed) {
    if (sameService(added) && !added.email?.trim()) return { state: 'emailUnknown' } as const
    return { state: 'mismatch' } as const
  }
  // Browser sign-in creates a signed-out slot before opening the page. Reuse it on retry.
  if (added?.edition && sameService(added) && !added.signedIn && accountAuthState(added) === 'signed-out'
    && agentDescriptor(entry.agent).accountBrowserSignIn?.editions.includes(added.edition)) {
    return { state: 'retryBrowser', id: added.id } as const
  }
  // The terminal may finish before core has checked (or discarded) the new account.
  return added ? { state: 'unconfirmed' } as const : { state: 'ready' } as const
}
