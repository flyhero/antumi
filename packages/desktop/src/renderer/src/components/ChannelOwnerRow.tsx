import { useEffect, useState } from 'react'
import { channelPlatform, type Channel, type ChannelPairing } from '@antumi/protocol'
import { setChannels, useChannels } from '../channels'
import { askConfirm } from '../confirm-dialog'
import { timeAgo } from '../conversation-state'
import { usePerform, useHostKey } from '../core-store'
import { t } from '../i18n'
import { CopyButton } from './CopyButton'

// Whose account a connection takes for the owner's, under its row: paired by sending the bot a code
// shown here, never by an ID typed in (docs/CHANNELS.md). how: how it runs when open, in words.
export function ChannelOwnerRow({ channel, how }: { channel: Channel; how: string }) {
  const host = useHostKey()
  const perform = usePerform()
  const all = useChannels()
  const [busy, setBusy] = useState(false)
  // before: when the owner it had was paired, so a new pairing is told from the one there was. ends:
  // on this computer's clock, which core's may be off from.
  const [pairing, setPairing] = useState<(ChannelPairing & { before: number | null; ends: number }) | null>(null)
  const [now, setNow] = useState(Date.now)
  const platform = channelPlatform(channel.platform).label
  const connected = channel.enabled && channel.state === 'connected'
  const owner = channel.owner ?? null
  const waiting = pairing !== null && (owner === null || owner.pairedAt === pairing.before)
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [waiting])
  const pair = async () => {
    setBusy(true)
    const next = await perform((rpc) => rpc.call('channels.pairOwner', { id: channel.id }))
    setBusy(false)
    if (!next) return
    const at = Date.now()
    setNow(at)
    setPairing({ ...next, before: owner?.pairedAt ?? null, ends: at + next.expiresInMs })
  }
  const unpair = async () => {
    if (!await askConfirm({ message: t('AgentChannels.ownerUnpairConfirm'), confirm: t('AgentChannels.ownerUnpair'), danger: true })) return
    setPairing(null)
    const saved = await perform((rpc) => rpc.call('channels.unpairOwner', { id: channel.id }))
    if (saved) setChannels(host, all.map((each) => (each.id === saved.id ? saved : each)))
  }
  const left = pairing ? Math.max(0, Math.ceil((pairing.ends - now) / 1000)) : 0
  const opens = (channel.ownerOpen ?? channel.open) === true
  return <div className="agent-channel-owner">
    <div className="agent-channel-owner-row">
      <p>{owner ? <><strong>{t('AgentChannels.ownerPaired')}</strong> · {owner.user} · {timeAgo(owner.pairedAt, now)}</> : <><strong>{t('AgentChannels.ownerUnpaired')}</strong> · {t(connected ? 'AgentChannels.ownerUnpairedHint' : 'AgentChannels.ownerConnectFirst')}</>}</p>
      <div className="agent-channel-actions">
        {!waiting && <button type="button" className="button small" disabled={busy || !connected} onClick={() => void pair()}>{t(owner ? 'AgentChannels.ownerRepair' : 'AgentChannels.ownerPair')}</button>}
        {waiting && <button type="button" className="button small ghost" onClick={() => setPairing(null)}>{t('AgentChannels.cancel')}</button>}
        {owner && <button type="button" className="button small ghost" onClick={() => void unpair()}>{t('AgentChannels.ownerUnpair')}</button>}
      </div>
    </div>
    {waiting && <div className="agent-channel-pairing">
      {left > 0 ? <>
        <p>{t('AgentChannels.pairSend', { platform })}</p>
        <div className="agent-channel-pairing-code"><output>{pairing.code}</output><CopyButton text={pairing.code} /><span>{t('AgentChannels.pairLeft', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</span></div>
        <p className="muted">{opens ? t('AgentChannels.pairOpens', { how }) : t('AgentChannels.pairLocked')}</p>
      </> : <div className="agent-channel-owner-row"><p>{t('AgentChannels.pairExpired')}</p><button type="button" className="button small" disabled={busy} onClick={() => void pair()}>{t('AgentChannels.pairAgain')}</button></div>}
    </div>}
  </div>
}
