import { Rejection } from './rejection'

// What a phone may put into a task, as far as core lets it: its projects come from the computer's
// recent ones or the folders it shares with the phone (conversations.create does the same), and a
// project the task already works in stays as it is. A phone reads what work was handed out but
// never consumes the result, adds a requirement as the user rather than the caller's agent, and
// sets up no squad.

export async function phoneTaskRepos(facts: { mobile: boolean; current: readonly string[]; wanted: string[] | undefined; resolve: (folder: string) => string | Promise<string> }): Promise<string[] | undefined> {
  if (!facts.mobile || facts.wanted === undefined) return facts.wanted
  const kept = new Set(facts.current)
  return Promise.all(facts.wanted.map((folder) => (kept.has(folder) ? folder : facts.resolve(folder))))
}

export function refusePhoneDelegationRead(facts: { mobile: boolean; read: boolean | undefined }): void {
  if (facts.mobile && facts.read) throw new Rejection('mobile-not-allowed', 'a phone cannot consume a delegation result')
}

export function refusePhoneCallerMessage(facts: { mobile: boolean; by: 'caller' | 'user' | undefined }): void {
  if (facts.mobile && facts.by !== 'user') throw new Rejection('mobile-not-allowed', 'a phone messages a handed-out task as the user')
}

export function refusePhoneSquad(facts: { mobile: boolean; squadId: string | null | undefined; currentSquadId?: string | null; profileId?: string | null }): void {
  if (facts.mobile && (facts.squadId || (facts.currentSquadId && (facts.squadId === null || facts.profileId)))) {
    throw new Rejection('mobile-not-allowed', 'squads are set up on the computer')
  }
}
