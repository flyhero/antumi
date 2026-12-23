import { useEffect, useId, useRef, useState } from 'react'
import { accountsSupported, activeAccount, type AgentProfile, type ChatCatalog, type Squad } from '@antumi/protocol'
import { useOccludesBrowser } from '../browser-occlusion'
import { useCore } from '../core-store'
import { localized, t } from '../i18n'
import { POSTER_SHAPES, agentPoster, posterModel, squadPoster, type Poster, type PosterRun, type PosterShape } from '../poster'
import { resolveSquadRoster } from '../squads'
import { CloseIcon } from './icons'
import { POSTER_VARIABLES, PosterCard } from './PosterCard'
import { Segmented, Toggle } from './SettingsControls'
import { SharePictureActions } from './SharePicture'

// 1080 wide reads soft once a feed has compressed it, so twice that.
const SCALE = 4
const SHAPES = localized(() => [{ value: 'portrait', label: t('Poster.portrait') }, { value: 'story', label: t('Poster.story') }] as const)

// What was finished is an extra: an older core, or a failed read, leaves the poster without it.
export function AgentPosterDialog({ profile, onClose }: { profile: AgentProfile; onClose: () => void }) {
  const rpc = useCore((state) => state.rpc)
  const [finished, setFinished] = useState(0)
  useEffect(() => {
    if (!rpc?.features.includes('finished-work')) return
    let current = true
    rpc.call('agentProfiles.finishedCalls', { id: profile.id }).then(({ count }) => { if (current) setFinished(count) }, () => {})
    return () => { current = false }
  }, [rpc, profile.id])
  return <PosterDialog poster={agentPoster(profile, finished)} onClose={onClose} />
}

export function SquadPosterDialog({ squad, onClose }: { squad: Squad; onClose: () => void }) {
  const rpc = useCore((state) => state.rpc)
  const profiles = useCore((state) => state.agentProfiles)
  const [finished, setFinished] = useState<Record<string, number>>({})
  useEffect(() => {
    if (!rpc?.features.includes('finished-work')) return
    let current = true
    rpc.call('squads.finishedWorks', { id: squad.id }).then((counts) => { if (current) setFinished(counts) }, () => {})
    return () => { current = false }
  }, [rpc, squad.id])
  return <PosterDialog poster={squadPoster(squad, resolveSquadRoster(squad, profiles), profiles, finished)} onClose={onClose} />
}

const catalogOf = ({ agent, modelProvider }: PosterRun) => `${agent}|${modelProvider ?? ''}`

// Names the model of each one on the poster, asking once for each list of models they pick from.
function usePosterModels(poster: Poster): (run: PosterRun) => string | null {
  const rpc = useCore((state) => state.rpc)
  const accounts = useCore((state) => state.accounts)
  const defaults = useCore((state) => state.chatSettings?.agentDefaultModels)
  const [catalogs, setCatalogs] = useState<Record<string, ChatCatalog | null>>({})
  const runs = new Map((poster.kind === 'agent' ? [poster.run] : poster.members.map((member) => member.run)).map((run) => [catalogOf(run), run]))
  const asked = useRef(runs)
  asked.current = runs
  const keys = [...runs.keys()].join()
  useEffect(() => {
    if (!rpc) return
    let current = true
    for (const [key, { agent, modelProvider }] of asked.current) {
      const account = !modelProvider && accounts && accountsSupported(agent) ? activeAccount(accounts, agent) : null
      rpc.call('conversations.chatCatalog', { agent, ...(modelProvider ? { modelProvider } : account ? { account } : {}) })
        .then((catalog) => { if (current) setCatalogs((known) => ({ ...known, [key]: catalog })) }, () => {})
    }
    return () => { current = false }
  }, [rpc, accounts, keys])
  return (run) => posterModel(run, catalogs[catalogOf(run)], defaults)
}

function PosterDialog({ poster, onClose }: { poster: Poster; onClose: () => void }) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const id = useId()
  const [shape, setShape] = useState<PosterShape>('portrait')
  const [description, setDescription] = useState(true)
  const [models, setModels] = useState(true)
  const modelOf = usePosterModels(poster)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return (
    <dialog ref={dialog} className="modal usage-share-dialog" aria-labelledby={`${id}-title`}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="modal-body">
        <header className="modal-header">
          <h2 id={`${id}-title`}>{t('Poster.title')}</h2>
          <button type="button" className="icon-button modal-close" aria-label={t('BackdropPicker.close')} onClick={onClose}><CloseIcon /></button>
        </header>
        <div className="usage-share">
          <div className="usage-share-preview" data-shape={shape}><PosterCard ref={card} poster={poster} shape={shape} description={description} modelOf={models ? modelOf : undefined} /></div>
          <div className="usage-share-options">
            <div className="usage-share-option">
              <span id={`${id}-shape`}>{t('Poster.size')}</span>
              <Segmented labelId={`${id}-shape`} value={shape} options={SHAPES} onChange={setShape} />
              <p className="muted">{shape === 'story' ? t('Poster.storyHint') : t('Poster.portraitHint')}</p>
            </div>
            {poster.description && (
              <div className="usage-share-option" data-inline>
                <span id={`${id}-description`}>{t('Poster.showDescription')}</span>
                <Toggle labelId={`${id}-description`} checked={description} onChange={setDescription} />
              </div>
            )}
            <div className="usage-share-option" data-inline>
              <span id={`${id}-models`}>{t('Poster.showModels')}</span>
              <Toggle labelId={`${id}-models`} checked={models} onChange={setModels} />
            </div>
            <p className="muted">{t('Poster.privacy')}</p>
            <SharePictureActions card={card} image={{ ...POSTER_SHAPES[shape], scale: SCALE, variables: POSTER_VARIABLES }}
              fileName={`${poster.name.replace(/[\\/:*?"<>|\p{Cc}]+/gu, '-')}-${shape === 'story' ? '9x16' : '3x4'}.png`} />
          </div>
        </div>
      </div>
    </dialog>
  )
}
