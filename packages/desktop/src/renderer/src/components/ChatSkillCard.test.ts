import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { t } from '../i18n'
import { ChatSkillCard, saveStep } from './ChatSkillCard'

const conversation = '11111111-1111-4111-8111-111111111111'
const render = (source: string) => renderToStaticMarkup(createElement(ChatSkillCard, { source, conversationId: conversation }))
// What core answers a re-ask: whether the conversation read outside content, and the skill the library holds under
// the name on screen.
const answer = (existing: string | null, outside: boolean) => ({ outside, existing: existing === null ? null : { id: 'learned-notes', text: existing } })

describe('ChatSkillCard', () => {
  it('shows the skill by its name and description, and the text as it was written', () => {
    const html = render('---\nname: notes\ndescription: Takes notes.\n---\nUse it.')
    expect(html).toContain(t('ChatSkillCard.title'))
    expect(html).toContain('>notes</span>')
    expect(html).toContain('<p class="chat-skill-card-description">Takes notes.</p>')
    expect(html).toContain('<pre class="chat-skill-card-text">')
    expect(html).toContain('Use it.')
  })

  it('calls a block that declares neither a name nor a description an untitled skill, and says nothing more', () => {
    const html = render('# 先跑测试')
    expect(html).toContain(t('ChatSkillCard.untitled'))
    expect(html).not.toContain('chat-skill-card-description')
    expect(html).toContain(t('ChatSkillCard.save'))
  })

  it('offers the two things it can do with the text, and nothing to compare until the library answers', () => {
    const html = render('---\nname: notes\ndescription: Takes notes.\n---\nUse it.')
    expect(html).toContain(`>${t('ChatSkillCard.edit')}</button>`)
    expect(html).toContain(`>${t('ChatSkillCard.save')}</button>`)
    expect(html).not.toContain(t('ChatSkillCard.update'))
    expect(html).not.toContain(t('ChatSkillCard.full'))
  })

  it('shows a description written as a bare value, and a name that goes with it', () => {
    // Core reads the text on the line, so a description a YAML reader would call a list is that text on the card,
    // and the name beside it is still a name.
    const html = render('---\nname: notes\ndescription: [Takes notes, and screenshots]\n---\nUse it.')
    expect(html).toContain('>notes</span>')
    expect(html).toContain('<p class="chat-skill-card-description">[Takes notes, and screenshots]</p>')
    expect(html).not.toContain(t('ChatSkillCard.untitled'))
    expect(html).not.toContain(t('ChatSkillCard.invalidName'))
  })

  it('says a name the library will not take cannot be saved under, and stays quiet about a name it will', () => {
    // Core refuses the whole request when the name on it is one it will not take, so the card says so itself.
    const html = render('---\nname: My Notes\ndescription: Takes notes.\n---\nUse it.')
    expect(html).toContain(t('ChatSkillCard.invalidName'))
    expect(html).toContain('>My Notes</span>')
    expect(render('---\nname: notes\ndescription: Takes notes.\n---\nUse it.')).not.toContain(t('ChatSkillCard.invalidName'))
    // A block with no name at all is untitled, not illegal.
    expect(render('# 先跑测试')).not.toContain(t('ChatSkillCard.invalidName'))
  })
})

describe('saveStep', () => {
  it('holds the first press back when the card has not yet shown what the conversation read, whatever else the press would do', () => {
    // The warning goes on the card, and the press after the reading is the one that writes.
    expect(saveStep(false, 'Use it.', null, answer(null, true))).toBe('warn')
    expect(saveStep(false, 'Use it.', 'Old.', answer('New.', true))).toBe('warn')
  })

  it('writes on the press after the card has shown it, when the library holds no different text under this name', () => {
    expect(saveStep(true, 'Use it.', null, answer(null, true))).toBe('write')
    // Nothing was read outside, so there is nothing to warn about.
    expect(saveStep(false, 'Use it.', null, answer(null, false))).toBe('write')
    // The library holds exactly this text: there is no difference to show.
    expect(saveStep(true, 'Use it.', 'Use it.', answer('Use it.', true))).toBe('write')
  })

  it('compares a skill the library already holds under this name before it is overwritten', () => {
    // The library's text moved since the card was last told, so what is on screen is compared with what it holds now.
    expect(saveStep(true, 'Use it.', 'Old.', answer('New.', true))).toBe('compare')
    // An ask that failed leaves the text to write: the card has nothing to compare against.
    expect(saveStep(true, 'Use it.', 'Old.', null)).toBe('write')
  })
})