import { CODEX_CONTEXT_MAX, CODEX_CONTEXT_MIN, type ChatSettings } from '@antumi/protocol'
import { setChatSettings, useCore, useHostKey } from '../core-store'
import { t } from '../i18n'
import { PromptSuggestionsRow, promptSuggestionsShown } from './PromptSuggestionsSetting'
import { SettingsRow, Toggle } from './SettingsControls'
import { TokenCountField } from './TokenCountField'

export function codexRuntimeShown(settings: ChatSettings): boolean {
  return promptSuggestionsShown('codex', settings) || settings.codexContextWindow !== undefined || settings.codexMinimalMode !== undefined
}

// Named as Codex's own app names them.
export function CodexRuntimeFields() {
  const host = useHostKey()
  const predictions = useCore((state) => Boolean(state.chatSettings && promptSuggestionsShown('codex', state.chatSettings)))
  const minimal = useCore((state) => state.chatSettings?.codexMinimalMode)
  const window = useCore((state) => state.chatSettings?.codexContextWindow)
  const limit = useCore((state) => state.chatSettings?.codexAutoCompactLimit)
  return <>
    {minimal !== undefined && (
      <SettingsRow
        label={t('CodexMinimalSettings.label')}
        description={t('CodexMinimalSettings.description')}
        control={(labelId) => (
          <Toggle labelId={labelId} checked={minimal} onChange={(next) => void setChatSettings(host, { codexMinimalMode: next })} />
        )}
      />
    )}
    {predictions && <PromptSuggestionsRow agent="codex" />}
    {window !== undefined && (
      <TokenCountField key={`window-${window}`} label={t('CodexContextSettings.window')} description={t('CodexContextSettings.windowDescription')}
        tokens={window} min={CODEX_CONTEXT_MIN} max={CODEX_CONTEXT_MAX} placeholder="272000"
        onSave={(next) => setChatSettings(host, { codexContextWindow: next })} />
    )}
    {limit !== undefined && (
      <TokenCountField key={`limit-${limit}`} label={t('CodexContextSettings.limit')} description={t('CodexContextSettings.limitDescription')}
        tokens={limit} min={CODEX_CONTEXT_MIN} max={CODEX_CONTEXT_MAX} placeholder="200000"
        onSave={(next) => setChatSettings(host, { codexAutoCompactLimit: next })} />
    )}
  </>
}
