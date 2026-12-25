import { CLAUDE_AUTO_COMPACT_MAX, CLAUDE_AUTO_COMPACT_MIN, type ChatSettings } from '@antumi/protocol'
import { setChatSettings, useCore, useHostKey } from '../core-store'
import { t } from '../i18n'
import { useHostPlace } from '../host-place'
import { PromptSuggestionsRow } from './PromptSuggestionsSetting'
import { SettingsRow, Toggle } from './SettingsControls'
import { TokenCountField } from './TokenCountField'

// Claude Code's own part of its runtime settings dialog: the next-message switch is there on any core.
export function claudeRuntimeShown(_settings: ChatSettings): boolean {
  return true
}

export function ClaudeRuntimeFields() {
  const at = useHostPlace()
  const host = useHostKey()
  const tokens = useCore((state) => state.chatSettings?.claudeAutoCompactWindow)
  const userBrowser = useCore((state) => state.chatSettings?.userBrowser)
  return <>
    <PromptSuggestionsRow agent="claude" startsLater />
    {tokens !== undefined && (
      <TokenCountField key={tokens} label={t('ClaudeAutoCompactSettings.window')} description={t('ClaudeAutoCompactSettings.description', at)}
        tokens={tokens} min={CLAUDE_AUTO_COMPACT_MIN} max={CLAUDE_AUTO_COMPACT_MAX} placeholder="200000"
        onSave={(next) => setChatSettings(host, { claudeAutoCompactWindow: next })} />
    )}
    {userBrowser !== undefined && (
      <SettingsRow
        label={t('SettingsPage.letClaudeCodeUseYourChrome')}
        description={t('SettingsPage.useTheClaudeInChromeExtensionToOpen')}
        control={(labelId) => (
          <Toggle labelId={labelId} checked={userBrowser} onChange={(next) => void setChatSettings(host, { userBrowser: next })} />
        )}
      />
    )}
  </>
}
