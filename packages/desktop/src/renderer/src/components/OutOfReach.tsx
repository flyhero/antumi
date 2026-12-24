import { useGaveUp, useOutOfReach } from '../host-links'
import { useHostKey } from '../host-scope'
import { useChat } from '../chat-state'
import { useChatDeliveries } from '../chat-deliveries'
import { useInitialMessages } from '../initial-messages'
import { ContextMenu, MenuItem, type MenuPoint } from './ContextMenu'
import { SeeHost } from './HostAway'
import { WarningIcon } from './icons'

// Under the header of a conversation, task or group chat whose computer is out of reach: what is
// there can be read, and what would act on it is out of use (`inert`) until that computer is back.
// `blank`: none of it was loaded before, so there is nothing to read either.
export function OutOfReachNotice({ blank = false }: { blank?: boolean }) {
  const host = useHostKey()
  const reason = useOutOfReach(blank)
  const failed = useGaveUp(host)
  return reason && <p className="out-of-reach-notice" role="status"><WarningIcon />{reason}{failed && <SeeHost host={host} className="link-button" />}</p>
}

// Whether a chat has nothing to show without its computer: not its history, nor a message sent from here.
export function useChatBlank(id: string | null): boolean {
  const loaded = useChat((chats) => id !== null && chats[id] !== undefined)
  const opening = useInitialMessages((messages) => id !== null && messages[id] !== undefined)
  const sent = useChatDeliveries((messages) => id !== null && (messages[id]?.length ?? 0) > 0)
  return !loaded && !opening && !sent
}

// In place of a row's menu, whose every action needs its computer.
export function OutOfReachMenu({ at, onClose }: { at: MenuPoint; onClose: () => void }) {
  const reason = useOutOfReach() ?? ''
  return <ContextMenu at={at} label={reason} onClose={onClose}><MenuItem label={reason} disabled onSelect={onClose} /></ContextMenu>
}
