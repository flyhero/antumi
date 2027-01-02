import type { CSSProperties, Ref } from 'react'
import { agentAvatarUri } from '@antumi/protocol'
import appIcon from '../assets/antumi-icon-96.png?inline'
import { getLanguage, t } from '../i18n'
import { groupSeats, listedMembers, posterTint, type Poster, type PosterFace, type PosterRun, type PosterShape } from '../poster'
import { agentLabel } from '../labels'
import { AgentIcon } from './icons'
import styles from './poster.css?raw'
import { AvatarPicture } from './AvatarPicture'

// The page's variables the sheet reads.
export const POSTER_VARIABLES = ['--palette-surface', '--text', '--text-muted', '--font'] as const

const FLOOR: Record<PosterShape, number> = { portrait: 380, story: 750 }
const FACE_SIZE: Record<PosterShape, number> = { portrait: 380, story: 460 }
const FACE_DROP = 30

function Face({ face, size, x, top }: { face: PosterFace; size: number; x: number; top: number }) {
  const style = { width: size, height: size, left: x - size / 2, top }
  const drawn = <img className="poster-face" src={agentAvatarUri(face.id, face.avatar)} alt="" style={style} />
  return face.image ? <AvatarPicture image={face.image} className="poster-face" style={style} fallback={drawn} /> : drawn
}

// Names, tools and counts, and the description and models (modelOf) where asked for: never instructions, projects or
// what was worked on.
export function PosterCard({ poster, shape, description, modelOf, ref }: { poster: Poster; shape: PosterShape; description: boolean; modelOf?: ((run: PosterRun) => string | null) | undefined; ref?: Ref<HTMLDivElement> }) {
  const lead = poster.kind === 'agent' ? poster.face : poster.members[0]?.face
  const tint = posterTint(lead ?? { id: poster.name })
  const style: CSSProperties & Record<`--${string}`, string> = { '--tint': tint, '--tint-ground': `color-mix(in oklch, ${tint} 34%, white)` }
  const floor = FLOOR[shape]
  const long = [...poster.name].length > (poster.kind === 'agent' ? 14 : 10) || undefined
  const total = poster.kind === 'squad' ? poster.members.reduce((sum, member) => sum + member.finished, 0) : 0
  const { listed, rest } = listedMembers(poster.kind === 'squad' ? poster.members : [])
  const two = listed.length > 4
  return (
    <div ref={ref} className="poster" data-kind={poster.kind} data-shape={shape} lang={getLanguage()} style={style}>
      <style>{styles}</style>
      {poster.kind === 'agent'
        ? <Face face={poster.face} size={FACE_SIZE[shape]} x={270} top={floor + FACE_DROP - FACE_SIZE[shape]} />
        : groupSeats(poster.members).map(({ member, size, x, bottom }) => <Face key={member.id} face={member.face} size={size} x={x} top={floor - bottom - size} />)}
      <div className="poster-words">
        <h3 data-long={long}>{poster.name}</h3>
        {description && poster.description && <p>{poster.description}</p>}
        {poster.kind === 'agent' && poster.finished > 0 && (
          <div className="poster-finished">{t('Poster.finishedCalls', { count: poster.finished })}</div>
        )}
        {poster.kind === 'squad' && (
          <ul className="poster-members" data-two={two || undefined}>
            {listed.map((member) => (
              <li key={member.id}>
                <span className="poster-tool" role="img" aria-label={agentLabel(member.run.agent)}><AgentIcon agent={member.run.agent} /></span><b>{member.name}</b>
                {modelOf && <span className="poster-model">{modelOf(member.run) ?? agentLabel(member.run.agent)}</span>}
                {member.finished > 0 && <em>{t('Poster.memberFinished', { count: member.finished })}</em>}
              </li>
            ))}
            {rest > 0 && <li><span>{t('Poster.moreMembers', { count: rest })}</span></li>}
          </ul>
        )}
      </div>
      <footer className="poster-foot">
        <img src={appIcon} alt="" /><b>Antumi</b>
        <span>{poster.kind === 'agent' ? [agentLabel(poster.run.agent), modelOf?.(poster.run)].filter(Boolean).join(' · ') : total > 0 ? t('Poster.finishedTogether', { count: total }) : t('Poster.teamOf', { count: poster.members.length })}</span>
      </footer>
    </div>
  )
}
