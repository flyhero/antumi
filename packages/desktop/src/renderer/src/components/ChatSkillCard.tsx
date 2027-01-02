import { SkillName } from '@antumi/protocol'
import { useEffect, useState } from 'react'
import { useHostKey, usePerform } from '../core-store'
import { openHostSettings } from '../front-host'
import { t } from '../i18n'
import { parseSkillPreview, unifiedSkillDiff } from '../skill-markdown'
import { DiffLines } from './DiffLines'
import './chat-skill-card.css'

type Answer = { outside: boolean; existing: { id: string; text: string } | null }

// What a press of 保存 does with what core has just answered: an outside reading the card has not shown yet is
// shown first and the write waits for the press that follows it, and an existing skill under the name on screen is
// compared before it is overwritten. Only the last of these lets the text go in.
export function saveStep(outside: boolean, text: string, held: string | null, found: Answer | null): 'warn' | 'compare' | 'write' {
  if (found && found.outside && !outside) return 'warn'
  if (found?.existing && found.existing.text !== text && (held === null || held !== found.existing.text)) return 'compare'
  return 'write'
}

// A SKILL.md an agent wrote out of this conversation: what it is called, how it differs from the skill
// already learned under that name, and the one way its text reaches the library, a press of 保存.
export function ChatSkillCard({ source, conversationId }: { source: string; conversationId: string }) {
  const host = useHostKey()
  const perform = usePerform()
  const [text, setText] = useState(source)
  const [editing, setEditing] = useState(false)
  const [before, setBefore] = useState<string | null>(null)
  const [view, setView] = useState<'full' | 'diff'>('full')
  // What the library holds under a name, the name it was asked about, and whether the conversation read outside
  // content. All three are asked of core and all are let go when the ask fails: none holds up what is on screen.
  const [known, setKnown] = useState<{ id: string; name: string | null; text: string } | null>(null)
  const [outside, setOutside] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  // The text the library was last asked about, so the comparison runs against what was written rather than
  // against what is being typed. It moves on a save, the one way this card writes.
  const [written, setWritten] = useState(source)

  const { name, description } = parseSkillPreview(text)
  // Core refuses the whole request when the name on it is one it will not take, `outside` and all, so a name it
  // would not read goes off the ask and is said on the card instead.
  const legal = name === null || SkillName.safeParse(name).success
  const asked = legal && name !== null ? { name } : {}

  // Asked again whenever the name on screen changes: a renamed skill is compared under its new name, and what the
  // library holds under the old one is no longer a version of this text.
  useEffect(() => {
    let live = true
    void (async () => {
      const found = await perform((rpc) => rpc.call('skills.learnedContext', { id: conversationId, ...asked }), () => {})
      if (!live || !found) return
      setKnown(found.existing ? { id: found.existing.id, name, text: found.existing.text } : null)
      setOutside(found.outside)
      // A skill already learned under this name is compared rather than repeated: what changed is what to see.
      if (found.existing && found.existing.text !== text) setView('diff')
    })()
    return () => { live = false }
  }, [conversationId, name, written])

  // What the library holds under the name on screen. A text the library holds under another name is not a version
  // of this skill, so it is set aside rather than compared, and 相同 is told apart from 未知 by what the library
  // holds rather than by the patch.
  const held = known !== null && known.name === name ? known.text : null
  const patch = held === null ? '' : unifiedSkillDiff(held, text)
  const changed = patch !== ''
  // The library holds exactly this text: there is no difference to show and nothing new for it to take in.
  const same = held !== null && !changed

  const save = async () => {
    if (saving) return
    setSaving(true)
    try {
      // Asked once more before the write, on the name now on screen: a name typed while the card was not looking
      // may already be taken, and then what would be overwritten is shown before it is overwritten.
      const found = await perform((rpc) => rpc.call('skills.learnedContext', { id: conversationId, ...asked }), () => {})
      if (found) setOutside(found.outside)
      const step = saveStep(outside, text, held, found)
      // Outside content read since the card was last asked is said before a word is written: the warning goes on the
      // card, and the press that follows the reading is the one that saves.
      if (step === 'warn') return
      if (step === 'compare' && found?.existing) {
        setKnown({ id: found.existing.id, name, text: found.existing.text })
        setView('diff')
        return
      }
      const repo = await perform((rpc) => rpc.call('skills.saveLearned', { text, conversationId }))
      if (!repo) return
      // What came back, not what was typed: the library normalizes what it stores, and a save that only trimmed
      // whitespace would otherwise leave a difference showing after it.
      const stored = await perform((rpc) => rpc.call('skills.readLearned', { id: repo.id }))
      const onFile = stored?.text ?? text
      setText(onFile)
      setWritten(onFile)
      setKnown({ id: repo.id, name, text: onFile })
      setEditing(false)
      setSaved(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <article className="chat-skill-card" aria-label={t('ChatSkillCard.title')}>
      <header className="chat-skill-card-head">
        <span className="chat-skill-card-title">{t('ChatSkillCard.title')}</span>
        <span className="chat-skill-card-name">{name ?? t('ChatSkillCard.untitled')}</span>
      </header>
      {description !== null && <p className="chat-skill-card-description">{description}</p>}
      {outside && <p className="chat-skill-card-outside" role="note">{t('ChatSkillCard.outside')}</p>}
      {!legal && <p className="chat-skill-card-note">{t('ChatSkillCard.invalidName')}</p>}
      {/* What the library holds under this name, said until the text has gone in: after a save the library holds
          exactly what was written, and the card has nothing left to compare. */}
      {!saved && changed && <p className="chat-skill-card-note">{t('ChatSkillCard.update')}</p>}
      {!saved && same && <p className="chat-skill-card-note">{t('ChatSkillCard.same')}</p>}
      {changed && <div className="chat-skill-card-views" role="group" aria-label={t('ChatSkillCard.full')}>
        <button type="button" className="button ghost" aria-pressed={view === 'full'} onClick={() => setView('full')}>{t('ChatSkillCard.full')}</button>
        <button type="button" className="button ghost" aria-pressed={view === 'diff'} onClick={() => setView('diff')}>{t('ChatSkillCard.diff')}</button>
      </div>}
      {editing
        ? <textarea
          className="input chat-skill-card-input"
          value={text}
          autoFocus
          disabled={saving}
          aria-label={t('ChatSkillCard.title')}
          onChange={(event) => { setText(event.target.value); setSaved(false) }}
        />
        : view === 'diff' && changed
          ? <DiffLines patch={patch} path="SKILL.md" />
          : <pre className="chat-skill-card-text">{text}</pre>}
      <footer className="chat-skill-card-actions">
        {editing
          ? <button type="button" className="button ghost" disabled={saving} onClick={() => { setText(before ?? source); setEditing(false); setBefore(null) }}>{t('ChatSkillCard.cancel')}</button>
          : <button type="button" className="button ghost" disabled={saving} onClick={() => { setBefore(text); setEditing(true); setSaved(false) }}>{t('ChatSkillCard.edit')}</button>}
        {!same && <button type="button" className="button primary" disabled={saving} onClick={() => void save()}>{saving ? t('ChatSkillCard.saving') : t('ChatSkillCard.save')}</button>}
        {saved && <span className="chat-skill-card-saved">{t('ChatSkillCard.saved')}</span>}
        {saved && <button type="button" className="link-button" onClick={() => openHostSettings(host, 'skills')}>{t('ChatSkillCard.view')}</button>}
      </footer>
    </article>
  )
}