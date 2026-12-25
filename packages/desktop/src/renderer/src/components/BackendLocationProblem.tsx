import type { ReactNode } from 'react'
import { ptyNeedsNewerLibc, type BackendProblem, type ChangedHostKey, type ConnectedHost } from '../../../shared/backend-location'
import { t, tr } from '../i18n'
import { CopyableCommand } from './CopyableCommand'

function Detail({ text }: { text: string }) {
  return text.trim() ? <pre className="backend-location-detail">{text.trim()}</pre> : null
}

function NodeFix() {
  return (
    <>
      <p>{t('BackendLocation.problemNodeFix')}</p>
      <p>{t('BackendLocation.problemNodeNvm')}</p>
      <CopyableCommand command="nvm install 24 && nvm alias default 24" />
      <p>{t('BackendLocation.problemNodeApt')}</p>
      <CopyableCommand command="curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -" />
      <CopyableCommand command="sudo apt-get install -y nodejs" />
    </>
  )
}

function SshNodeFix() {
  return (
    <>
      <p>{t('BackendLocation.problemNodeFixSsh')}</p>
      <p>{t('BackendLocation.problemNodeNvm')}</p>
      <CopyableCommand command="nvm install 24 && nvm alias default 24" />
      <p>{t('BackendLocation.problemNodeApt')}</p>
      <CopyableCommand command="curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -" />
      <CopyableCommand command="sudo apt-get install -y nodejs" />
    </>
  )
}

// Quoted only where a shell needs it, brackets included; the same in every one of them.
const word = (text: string) => /^[\w.:/-]+$/.test(text) ? text : `"${text}"`

// `host` is what ssh was given, for when it did not say what it has the key under.
function removeOldKey(host: string, { name, file }: ChangedHostKey): string {
  return `ssh-keygen -R ${word(name ?? host.slice(host.lastIndexOf('@') + 1))}${file ? ` -f ${word(file)}` : ''}`
}

type ProblemContent = { title: string; body: ReactNode; retry: boolean; acceptSharedStorage?: boolean }

// What went wrong on a server, as a title, and what to do about it; null for a problem only WSL has.
function sshProblemContent(problem: BackendProblem, host: string, label = host): ProblemContent | null {
  switch (problem.kind) {
    case 'ssh-unavailable':
      return { title: t('BackendLocation.problemSshUnavailable'), body: <p>{t('BackendLocation.problemSshUnavailableFix')}</p>, retry: true }
    case 'ssh-host-key':
      if (problem.changed) {
        return {
          title: t('BackendLocation.problemSshHostKeyChanged', { host: label }),
          body: <><p>{t('BackendLocation.problemSshHostKeyChangedFix')}</p><CopyableCommand command={removeOldKey(host, problem.changed)} /><p>{t('BackendLocation.problemSshHostKeyFix')}</p><CopyableCommand command={`ssh ${host}`} /><Detail text={problem.detail} /></>,
          retry: true
        }
      }
      return { title: t('BackendLocation.problemSshHostKey', { host: label }), body: <><p>{t('BackendLocation.problemSshHostKeyFix')}</p><CopyableCommand command={`ssh ${host}`} /><Detail text={problem.detail} /></>, retry: true }
    case 'ssh-auth':
      return { title: t('BackendLocation.problemSshAuth', { host: label }), body: <><p>{t('BackendLocation.problemSshAuthFix')}</p><Detail text={problem.detail} /></>, retry: true }
    case 'ssh-unreachable':
      return { title: t('BackendLocation.problemSshUnreachable', { host: label }), body: <><p>{t('BackendLocation.problemSshUnreachableFix')}</p><Detail text={problem.detail} /></>, retry: true }
    case 'ssh-shared-storage':
      return {
        title: t('BackendLocation.problemSshSharedStorage', { host: label, filesystem: problem.filesystem }),
        body: <p>{t('BackendLocation.problemSshSharedStorageFix')}</p>,
        // Trying again still helps once the data folder has moved to a local disk.
        retry: true,
        acceptSharedStorage: true
      }
    case 'os':
      return { title: t('BackendLocation.problemOs', { host: label, os: problem.os }), body: null, retry: false }
    case 'arch':
      return { title: t('BackendLocation.problemArchSsh', { host: label, arch: problem.arch }), body: null, retry: false }
    case 'linger':
      return { title: t('BackendLocation.problemLinger', { host: label }), body: <><p>{t('BackendLocation.problemLingerFix')}</p><CopyableCommand command="sudo loginctl enable-linger $USER" /></>, retry: true }
    case 'login-environment':
      return { title: t('BackendLocation.problemLoginSsh', { host: label }), body: <><p>{t('BackendLocation.problemLoginSshFix')}</p><CopyableCommand command={`ssh ${host}`} /></>, retry: true }
    case 'node-missing':
      return { title: t('BackendLocation.problemNodeMissingSsh', { host: label }), body: <SshNodeFix />, retry: true }
    case 'node-old':
      return { title: t('BackendLocation.problemNodeOldSsh', { host: label, version: problem.version }), body: <><p>{tr('BackendLocation.problemNodeFound', { path: <code>{problem.path}</code> })}</p><SshNodeFix /></>, retry: true }
    case 'node-download':
      return { title: t('BackendLocation.problemNodeDownloadSsh', { host: label }), body: <><p>{t('BackendLocation.problemNodeDownloadFix')}</p><Detail text={problem.detail} /><SshNodeFix /></>, retry: true }
    case 'install':
      return { title: t('BackendLocation.problemInstallSsh', { host: label }), body: <Detail text={problem.detail} />, retry: true }
    case 'pty':
      return ptyNeedsNewerLibc(problem.detail)
        ? { title: t('BackendLocation.problemPtySsh', { host: label }), body: <><p>{t('BackendLocation.problemPtySshFix')}</p><Detail text={problem.detail} /></>, retry: true }
        : { title: t('BackendLocation.problemPtyLoadSsh', { host: label }), body: <><p>{t('BackendLocation.problemPtyLoadFix')}</p><Detail text={problem.detail} /></>, retry: true }
    case 'start':
      return { title: t('BackendLocation.problemStartSsh', { host: label }), body: <><p>{tr('BackendLocation.problemStartSshFix', { log: <code>~/.antumi/logs/core.log</code> })}</p><Detail text={problem.detail} /></>, retry: true }
    default:
      return null
  }
}

// What went wrong in a distro, as a title, and what to do about it; null for a problem only a
// server has. `distro` is the one most problems are about without naming it.
function wslProblemContent(problem: BackendProblem, distro: string): ProblemContent | null {
  switch (problem.kind) {
    case 'wsl-unavailable':
      return { title: t('BackendLocation.problemWslUnavailable'), body: <><p>{t('BackendLocation.problemWslUnavailableFix')}</p><CopyableCommand command="wsl --install" /></>, retry: true }
    case 'wsl-unknown':
      return { title: t('BackendLocation.problemWslUnknown', { distro }), body: <><p>{t('BackendLocation.problemWslUnknownFix')}</p><Detail text={problem.detail} /></>, retry: true }
    case 'distro-missing':
      return { title: t('BackendLocation.problemDistroMissing', { distro: problem.distro }), body: <p>{t('BackendLocation.problemDistroMissingFix')}</p>, retry: false }
    case 'distro-wsl1':
      return { title: t('BackendLocation.problemWsl1', { distro: problem.distro }), body: <><p>{t('BackendLocation.problemWsl1Fix')}</p><CopyableCommand command={`wsl --set-version ${problem.distro} 2`} /></>, retry: true }
    case 'arch':
      return { title: t('BackendLocation.problemArch', { distro, arch: problem.arch }), body: null, retry: false }
    case 'login-environment':
      return { title: t('BackendLocation.problemLogin', { distro }), body: <><p>{t('BackendLocation.problemLoginFix')}</p><CopyableCommand command={`wsl -d ${distro}`} /></>, retry: true }
    case 'node-missing':
      return { title: t('BackendLocation.problemNodeMissing', { distro }), body: <NodeFix />, retry: true }
    case 'node-old':
      return { title: t('BackendLocation.problemNodeOld', { distro, version: problem.version }), body: <><p>{tr('BackendLocation.problemNodeFound', { path: <code>{problem.path}</code> })}</p><NodeFix /></>, retry: true }
    case 'node-download':
      return { title: t('BackendLocation.problemNodeDownload', { distro }), body: <><p>{t('BackendLocation.problemNodeDownloadFix')}</p><Detail text={problem.detail} /><NodeFix /></>, retry: true }
    case 'install':
      return { title: t('BackendLocation.problemInstall', { distro }), body: <Detail text={problem.detail} />, retry: true }
    case 'pty':
      return ptyNeedsNewerLibc(problem.detail)
        ? { title: t('BackendLocation.problemPty', { distro }), body: <><p>{t('BackendLocation.problemPtyFix')}</p><Detail text={problem.detail} /></>, retry: true }
        : { title: t('BackendLocation.problemPtyLoad', { distro }), body: <><p>{t('BackendLocation.problemPtyLoadFix')}</p><Detail text={problem.detail} /></>, retry: true }
    case 'start':
      return { title: t('BackendLocation.problemStart', { distro }), body: <><p>{tr('BackendLocation.problemStartFix', { log: <code>~/.antumi/logs/core.log</code> })}</p><Detail text={problem.detail} /></>, retry: true }
    default:
      return null
  }
}

// What went wrong at a host, as a title, and what to do about it.
export function problemContent(problem: BackendProblem, host: Pick<ConnectedHost, 'location' | 'name'>): ProblemContent | null {
  const { location } = host
  switch (location.kind) {
    case 'ssh': return sshProblemContent(problem, location.host, host.name ?? location.host)
    case 'wsl': return wslProblemContent(problem, location.distro)
    // Nothing is installed or reached here, so there is one way to fail.
    case 'local': return {
      title: t('BackendLocation.problemStartLocal'),
      body: <><p>{tr('BackendLocation.problemStartLocalFix', { log: <code>~/.antumi/logs/core.log</code> })}</p>{'detail' in problem && <Detail text={problem.detail} />}</>,
      retry: true
    }
  }
}
