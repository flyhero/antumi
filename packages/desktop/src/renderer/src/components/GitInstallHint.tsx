import { useCore } from '../core-store'
import { t } from '../i18n'
import { CopyButton } from './CopyButton'

// Keep the clipboard limited to known commands, even when connected to a newer core.
const commands = new Map([
  ['xcode-select', 'xcode-select --install'],
  ['winget', 'winget install --id Git.Git -e'],
  ['apt-get', 'apt-get install git'],
  ['dnf', 'dnf install git'],
  ['pacman', 'pacman -S git'],
  ['apk', 'apk add git'],
  ['zypper', 'zypper install git'],
  ['yum', 'yum install git']
])

export function GitInstallHint() {
  const installer = useCore((s) => s.environment?.checks.find((check) => check.tool === 'git')?.gitInstaller)
  const command = installer && commands.get(installer.manager)
  if (!command) return <span>{t('environmentText.installGitWithYourSystemPackageManager')}</span>
  const text = installer.sudo ? `sudo ${command}` : command
  return <><code>{text}</code><CopyButton text={text} label={t('InstalledAgentsSettings.copyCommand')} /></>
}
