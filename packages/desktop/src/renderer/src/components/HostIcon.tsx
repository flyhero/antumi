import type { ReactElement } from 'react'
import type { BackendLocation } from '../../../shared/backend-location'
import { CloudIcon, LaptopIcon, TerminalIcon } from './icons'

// A computer by the kind of place it is: this one, a Linux inside it (WSL), a server elsewhere.
// One place for it, so a row, a menu and a chooser never draw the same computer two ways.
export function HostIcon({ kind }: { kind: BackendLocation['kind'] }): ReactElement {
  switch (kind) {
    case 'local': return <LaptopIcon />
    case 'wsl': return <TerminalIcon />
    case 'ssh': return <CloudIcon />
  }
}
