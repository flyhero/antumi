import { useEffect, useMemo, useState } from 'react'
import { Image } from 'react-native'
import { SvgXml } from 'react-native-svg'
import type { AgentProfile, AgentProfileAvatar } from '@antumi/protocol'
import { fetchAvatarImage, useSession } from '../session'
import { agentAvatarXml } from './agent-mascots'

// A saved agent's face, as the desktop draws it.
export type Face = { id: string; avatar?: AgentProfileAvatar; image?: string }

// By id, the hash of the picture, so one fetched from any computer is the same everywhere.
const pictures = new Map<string, string>()
const asked = new Map<string, Promise<string | null>>()

// Null until it arrives, or where the computer has no such picture; the drawn face shows meanwhile.
function usePicture(id: string | undefined): string | null {
  // Asked again once a link is up.
  const welcome = useSession((s) => s.welcome)
  const [, arrived] = useState(0)
  useEffect(() => {
    if (!id || pictures.has(id)) return
    let current = true
    let answer = asked.get(id)
    if (!answer) {
      answer = fetchAvatarImage(id).finally(() => asked.delete(id))
      asked.set(id, answer)
    }
    void answer.then((image) => {
      if (!image) return
      pictures.set(id, image)
      if (current) arrived((count) => count + 1)
    })
    return () => { current = false }
  }, [id, welcome])
  return id ? pictures.get(id) ?? null : null
}

// The uploaded picture, else the drawn face: frameless, in the drawing's own colours, which no theme
// token reaches, as on the desktop.
export function MascotFace({ face, size }: { face: Face; size: number }) {
  const { id, avatar } = face
  const picture = usePicture(face.image)
  const xml = useMemo(() => agentAvatarXml(id, avatar), [id, avatar])
  if (picture) return <Image source={{ uri: picture }} style={{ width: size, height: size, borderRadius: size / 2 }} accessibilityIgnoresInvertColors />
  return <SvgXml xml={xml} width={size} height={size} />
}

export function profileFace(profile: Pick<AgentProfile, 'id' | 'avatar' | 'avatarImage'>): Face {
  return {
    id: profile.id,
    ...(profile.avatar ? { avatar: profile.avatar } : {}),
    ...(profile.avatarImage ? { image: profile.avatarImage } : {})
  }
}

// The face of a saved agent the computer lists; null for an agent called as it is, whose stand-in
// profile has no face of its own and keeps its agent's mark, or where the list is not read yet.
export function useSavedFace(profileId: string | null | undefined): Face | null {
  const profile = useSession((s) => profileId ? s.agents?.find((each) => each.id === profileId) : undefined)
  return useMemo(() => profile ? profileFace(profile) : null, [profile])
}
