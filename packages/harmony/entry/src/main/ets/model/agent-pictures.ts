import type { AgentProfile } from './agents'

// The pictures the user uploaded for saved agents, so what draws a face by its agent's id finds one
// without being handed it. Kept by the picture's own id, a hash, the same on every computer.
const urls: Map<string, string> = new Map<string, string>()
// Agent id to its picture's id, for the connected computer: a phone has one link at a time.
let chosen: Map<string, string> = new Map<string, string>()
let revision = 0

// The agents as they are now; null forgets them. The picture ids not yet held.
export function setAgentPictures(profiles: AgentProfile[] | null): string[] {
  const next = new Map<string, string>()
  const missing: string[] = []
  const all: AgentProfile[] = profiles ?? []
  all.forEach((profile: AgentProfile) => {
    const image = profile.avatarImage
    if (image === null) return
    next.set(profile.id, image)
    if (!urls.has(image) && missing.indexOf(image) < 0) missing.push(image)
  })
  if (next.size !== chosen.size || all.some((profile: AgentProfile) => next.get(profile.id) !== chosen.get(profile.id))) revision += 1
  chosen = next
  return missing
}

// A data URL the computer sent for a picture id.
export function keepAgentPicture(image: string, url: string): void {
  urls.set(image, url)
  revision += 1
}

// The agent's picture as a data URL; '' for none, or until it arrives.
export function agentPicture(agentId: string): string {
  const image = chosen.get(agentId)
  return image === undefined ? '' : urls.get(image) ?? ''
}

// Counts the changes, so what draws them knows to draw again.
export function agentPicturesRevision(): number {
  return revision
}
