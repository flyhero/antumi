import type { ReactNode } from 'react'
import type { HostKey } from '../../../shared/backend-location'
import { useConfigurationHost, useFrontHost, useHostForNew, useHostOf } from '../front-host'
import { HostScope, ScopeGuard, useHostKeys } from '../host-scope'

// Where each part of the window gets its host from. A pane that is given another host starts over:
// what it holds, as the text typed in it, is of the one it was drawn for.

// Nothing is drawn until main has said which hosts there are, which it does without waiting for a
// backend.
export function HostsKnown({ children }: { children: ReactNode }) {
  return useHostKeys().length > 0 ? children : null
}

function Scoped({ host, children }: { host: HostKey; children?: ReactNode }) {
  return <ScopeGuard key={host}><HostScope host={host}>{children}</HostScope></ScopeGuard>
}

// A conversation, task, group chat, team or terminal, and all beside it.
export function ItemScope({ id, children }: { id: string; children?: ReactNode }) {
  return <Scoped host={useHostOf(id)}>{children}</Scoped>
}

// The bars, which speak of what is in front.
export function FrontScope({ children }: { children?: ReactNode }) {
  return <Scoped host={useFrontHost()}>{children}</Scoped>
}

// What every host has one of, as a question it asks or the polling of it: drawn for each apart.
export function EachHost({ children }: { children?: ReactNode }) {
  return useHostKeys().map((host) => <Scoped key={host} host={host}>{children}</Scoped>)
}

// What offers to start something new: the projects and agents of where it will be.
export function NewScope({ children }: { children?: ReactNode }) {
  return <Scoped host={useHostForNew()}>{children}</Scoped>
}

// Beside panes of their own scope: what they share follows the one in front, and is not drawn anew as
// the user goes from one to the other.
export function BesideScope({ id, children }: { id: string; children?: ReactNode }) {
  return <ScopeGuard><HostScope host={useHostOf(id)}>{children}</HostScope></ScopeGuard>
}

// The pages that show one host's agents, routines, worktrees and settings at a time.
export function ConfigurationScope({ children }: { children?: ReactNode }) {
  return <Scoped host={useConfigurationHost()}>{children}</Scoped>
}

// A page that was opened for a host by name; without one, for the one in front.
export function OpenedScope({ host, children }: { host: HostKey | null; children?: ReactNode }) {
  const front = useFrontHost()
  return <Scoped host={host ?? front}>{children}</Scoped>
}
