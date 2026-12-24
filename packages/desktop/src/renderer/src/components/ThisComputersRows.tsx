import { createContext, useContext, type ReactNode } from 'react'
import { useAnotherChosen } from '../host-choice'
import { HostScope, useHostKeys } from '../host-scope'
import { ThisComputerMark } from './HostMark'

const Marked = createContext(false)

// Settings of this computer on a page that has some of the chosen one's too: each row in it, or the
// title of a group, says so while another computer is chosen. Nothing is drawn around them.
export function ThisComputersRows({ children }: { children: ReactNode }) {
  return <Marked.Provider value={useAnotherChosen()}>{children}</Marked.Provider>
}

export const useMarkedRows = (): boolean => useContext(Marked)

// Under a title that carries the mark for all of them.
export function RowsUnderTitle({ children }: { children: ReactNode }) {
  return <Marked.Provider value={false}>{children}</Marked.Provider>
}

export function RowMark() {
  return useMarkedRows() ? <ThisComputerMark /> : null
}

// A row's label with the mark beside it, not in it: the label is what names the row's control.
export function RowHeading({ children }: { children: ReactNode }) {
  return useMarkedRows() ? <div className="settings-row-heading">{children}<ThisComputerMark /></div> : children
}

// What is this computer's asks the backend here, whichever computer the rest is shown of.
export function OnThisComputer({ children }: { children: ReactNode }) {
  return useHostKeys().includes('local') ? <HostScope host="local">{children}</HostScope> : children
}
