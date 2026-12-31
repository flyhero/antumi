import { t } from '../i18n'
import { DEFAULT_WORKTREE_CLEAN_DAYS, WORKTREE_CLEAN_DAYS } from '@antumi/protocol'
import { setChatSettings, useCore, useHostKey } from '../core-store'
import { setWorktreesOpen } from '../window-store'
import { Segmented, SettingsRow, Toggle } from './SettingsControls'

// On by default; on, how long a worktree no conversation or task uses waits before core cleans it,
// when it holds nothing that would be lost. Hidden against a core that does not clean on its own.
export function WorktreeCleanSettings() {
  const host = useHostKey()
  const days = useCore((state) => state.chatSettings?.worktreeCleanDays)
  const safe = useCore((state) => state.rpc?.features.includes('worktree-safe-clean'))
  if (days === undefined) return null
  return <>
    <SettingsRow
      label={t('WorktreeCleanSettings.cleanUpUnusedWorktrees')}
      description={t(safe ? 'WorktreeCleanSettings.description' : 'Storage.oldCore')}
      control={(labelId) => (
        <Toggle disabled={!safe && days === null} labelId={labelId} checked={days !== null} onChange={(on) => void setChatSettings(host, { worktreeCleanDays: on ? DEFAULT_WORKTREE_CLEAN_DAYS : null })} />
      )}
    />
    {safe && days !== null && (
      <SettingsRow
        label={t('WorktreeCleanSettings.after')}
        control={(labelId) => (
          <Segmented labelId={labelId} value={String(days)}
            options={WORKTREE_CLEAN_DAYS.map((each) => ({ value: String(each), label: t('WorktreeCleanSettings.days', { each }) }))}
            onChange={(value) => void setChatSettings(host, { worktreeCleanDays: Number(value) })} />
        )}
      />
    )}
    <SettingsRow
      label={t('WorktreeCleanSettings.all')}
      description={t('WorktreeCleanSettings.allDescription')}
      control={() => <button type="button" className="button" onClick={() => setWorktreesOpen(true)}>{t('WorktreeCleanSettings.open')}</button>}
    />
  </>
}
