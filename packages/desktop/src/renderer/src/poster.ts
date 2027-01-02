import { PALETTE, agentAvatar, type AgentKind, type AgentProfile, type AgentProfileAvatar, type ChatCatalog, type ChatSettings, type Squad, type SquadMember } from '@antumi/protocol'
import { agentDefaultModelChoice, resolveEffectiveModelChoice } from './agent-models'

// A picture to introduce an agent or a team with. It leads with who they are: most have finished
// little inside Antumi, so what they finished is shown only where there is some.
export type PosterFace = { id: string; avatar?: AgentProfileAvatar | undefined; image?: string | null | undefined }
// What one runs on, as picked; a model left out is the default.
export type PosterRun = { agent: AgentKind; modelProvider: string | null; model: string | null }
export type PosterMember = { id: string; name: string; run: PosterRun; face: PosterFace; finished: number }
export type Poster = { name: string; description: string } & (
  | { kind: 'agent'; run: PosterRun; face: PosterFace; finished: number }
  // The leader first.
  | { kind: 'squad'; members: PosterMember[] }
)

export const POSTER_SHAPES = {
  // What feeds and articles show whole.
  portrait: { width: 540, height: 720 },
  // A phone's full screen, whose app draws a caption over the bottom and buttons down the right.
  story: { width: 540, height: 960 }
} as const
export type PosterShape = keyof typeof POSTER_SHAPES

const posterRun = ({ agent, modelProvider, model }: Pick<SquadMember, 'agent' | 'modelProvider' | 'model'>): PosterRun => ({ agent, modelProvider: modelProvider ?? null, model })

// The name of the model one runs, the default's where none is picked; null while it cannot be told.
export function posterModel({ agent, modelProvider, model }: PosterRun, catalog: ChatCatalog | null | undefined, defaults: ChatSettings['agentDefaultModels'] | undefined): string | null {
  const picked = resolveEffectiveModelChoice({ ...(model ? { model } : {}) }, agentDefaultModelChoice(agent, modelProvider, defaults, catalog)).model
  const listed = catalog?.models.find((each) => picked ? each.id === picked : each.isDefault)
  // Some agents put who serves it in front: "OpenCode / Big Pickle".
  const name = (listed?.label ?? picked)?.split('/').at(-1)?.trim()
  // "Auto" names no model.
  return name && !/^(auto|default)\b/i.test(name) ? name : null
}

export const agentPoster = (profile: AgentProfile, finished: number): Poster => ({
  kind: 'agent', name: profile.name, description: profile.description, run: posterRun(profile), face: { id: profile.id, avatar: profile.avatar, image: profile.avatarImage }, finished
})

// members: the roster as resolved from the saved agents. One that is no saved agent has only its
// tool's logo in the app; among faces it gets a face of its own, always the same.
export function squadPoster(squad: Pick<Squad, 'name' | 'description' | 'leaderId'>, members: readonly SquadMember[], profiles: Readonly<Record<string, AgentProfile>>, finished: Readonly<Record<string, number>>): Poster {
  const ordered = [...members].sort((a, b) => Number(b.id === squad.leaderId) - Number(a.id === squad.leaderId))
  return {
    kind: 'squad', name: squad.name, description: squad.description ?? '',
    members: ordered.map((member) => ({
      id: member.id, name: member.name, run: posterRun(member), finished: finished[member.id] ?? 0,
      face: { id: member.profileId ?? member.id, avatar: member.profileId ? profiles[member.profileId]?.avatar : undefined, image: member.profileId ? profiles[member.profileId]?.avatarImage : undefined }
    }))
  }
}

export const posterTint = ({ id, avatar }: PosterFace): string => {
  const { color } = agentAvatar(id, avatar)
  return (PALETTE.find((each) => each.id === color) ?? PALETTE[0]).base
}

const ROW = 5
const MOST_BEHIND = ROW * 2

export type Seat = { member: PosterMember; size: number; x: number; bottom: number }

// A group photo on a 540-wide stage, from the back to the front: the leader in the middle, two
// beside, everyone else in rows behind. x is a seat's middle, bottom its distance above the floor's
// line (below it when negative). Past two rows the rest are only listed.
export function groupSeats(members: readonly PosterMember[]): Seat[] {
  const [leader, ...others] = members
  if (!leader) return []
  if (others.length === 0) return [{ member: leader, size: 380, x: 270, bottom: -30 }]
  if (others.length === 1) return [...others.map((member) => ({ member, size: 240, x: 400, bottom: -20 })), { member: leader, size: 290, x: 180, bottom: -50 }]
  const few = others.length === 2
  const beside = others.slice(0, 2).map((member, index): Seat => few
    ? { member, size: 240, x: index ? 420 : 120, bottom: -10 }
    : { member, size: 200, x: index ? 430 : 110, bottom: -10 })
  const behind = others.slice(2, 2 + MOST_BEHIND)
  const rows = Array.from({ length: Math.ceil(behind.length / ROW) }, (_, index) => behind.slice(index * ROW, (index + 1) * ROW))
  const back = rows.flatMap((row, index) => {
    const step = Math.min(125, 416 / Math.max(1, row.length - 1))
    return row.map((member, at): Seat => ({ member, size: 160, x: 270 + (at - (row.length - 1) / 2) * step, bottom: 130 + index * 85 }))
  }).reverse()
  return [...back, ...beside, { member: leader, size: few ? 250 : 270, x: 270, bottom: few ? -30 : -50 }]
}

const LISTED = 8
export function listedMembers(members: readonly PosterMember[]): { listed: readonly PosterMember[]; rest: number } {
  return members.length <= LISTED ? { listed: members, rest: 0 } : { listed: members.slice(0, LISTED - 1), rest: members.length - LISTED + 1 }
}
