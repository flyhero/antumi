import { MAX_ENHANCE_REQUIREMENTS } from '@antumi/protocol'
import { t } from '../i18n'
import { setPreference, usePreferences } from '../preferences'
import { usePromptEnhanceSupported } from '../prompt-enhance'
import { SettingsRow, Toggle } from './SettingsControls'
import './prompt-enhance.css'

// Whether the composer offers to rewrite a message, and what the user wants of the rewriting.
export function PromptEnhanceSettings() {
  const supported = usePromptEnhanceSupported()
  const shown = usePreferences((state) => state.promptEnhance)
  const requirements = usePreferences((state) => state.promptEnhanceRequirements)
  if (!supported) return null
  return <>
    <SettingsRow
      label={t('PromptEnhance.enhance')}
      description={t('PromptEnhance.settingDescription')}
      control={(labelId) => <Toggle labelId={labelId} checked={shown} onChange={(next) => setPreference('promptEnhance', next)} />}
    />
    {shown && <SettingsRow
      label={t('PromptEnhance.requirements')}
      description={t('PromptEnhance.requirementsDescription')}
      control={(labelId) => <textarea
        aria-labelledby={labelId}
        className="input chat-enhance-requirements"
        rows={3}
        maxLength={MAX_ENHANCE_REQUIREMENTS}
        value={requirements}
        placeholder={t('PromptEnhance.requirementsPlaceholder')}
        onChange={(event) => setPreference('promptEnhanceRequirements', event.target.value)}
      />}
    />}
  </>
}
