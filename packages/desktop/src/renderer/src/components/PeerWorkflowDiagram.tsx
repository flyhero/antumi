import { t } from '../i18n'

// 设置 → 跨主机节点的原理图 (docs/PRD 跨主机智能体团队): three moves between this computer and the
// far one — the public key ride that builds the SSH trust, the pairing handshake that rides that
// trust, and the callback by which the far node comes back to run tasks. Everything reads semantic
// tokens (style attributes only: presentation attributes do not take var()), so it follows whichever
// palette and light/dark the window is in.
export function PeerWorkflowDiagram() {
  const line = { stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const
  const detail = { fill: 'var(--text-3)', fontSize: 11 } as const
  const label = { fill: 'var(--text)', fontSize: 12, fontWeight: 600 } as const
  const boxTitle = { fill: 'var(--text)', fontSize: 13, fontWeight: 600 } as const
  const boxSub = { fill: 'var(--text-muted)', fontSize: 11 } as const
  const boxHint = { fill: 'var(--text-3)', fontSize: 11 } as const
  const glyph = { fill: 'none', stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const

  // One SSH lane between the two computers: a numbered label, the arrow itself, and what it is for.
  // The texts arrive already translated: `t`'s key type narrows only on literals, not on a parameter.
  const lane = (no: string, cy: number, labelText: string, detailText: string, fromRight = false) => (
    <g key={no}>
      <text x={198} y={cy - 8} style={label}>{`${no} ${labelText}`}</text>
      <line x1={fromRight ? 556 : 198} y1={cy} x2={fromRight ? 198 : 556} y2={cy} style={line} markerEnd="url(#peer-arrow)" />
      <text x={198} y={cy + 16} style={detail}>{detailText}</text>
    </g>
  )

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', background: 'var(--surface)', padding: '8px 14px 10px', overflowX: 'auto' }}>
      <p className="settings-row-label" style={{ marginTop: 4 }}>{t('PeerSettings.workflow')}</p>
      <svg viewBox="0 0 760 240" role="img" aria-label={t('PeerSettings.workflow')} style={{ width: '100%', minWidth: 640, height: 'auto', display: 'block' }}>
        <defs>
          <marker id="peer-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--text-muted)' }} />
          </marker>
        </defs>

        {/* The two computers: this one holds the private key, the far one ends up holding the public key. */}
        {[{ x: 12, cx: 97, title: t('PeerSettings.workflowThisDevice'), holds: t('PeerSettings.workflowHoldsKey') },
          { x: 578, cx: 663, title: t('PeerSettings.workflowFarDevice'), holds: t('PeerSettings.workflowStoresKey') }].map(({ x, cx, title, holds }) => (
          <g key={x}>
            <rect x={x} y={52} width={170} height={150} rx="12" style={{ fill: 'var(--fill)', stroke: 'var(--border-2)' }} />
            <rect x={cx - 11} y={78} width={22} height={15} rx="3" style={glyph} />
            <line x1={cx - 18} y1={97} x2={cx + 18} y2={97} style={glyph} />
            <text x={cx} y={130} textAnchor="middle" style={boxTitle}>{title}</text>
            <text x={cx} y={152} textAnchor="middle" style={boxSub}>Antumi</text>
            <text x={cx} y={172} textAnchor="middle" style={boxHint}>{holds}</text>
          </g>
        ))}

        {lane('①', 100, t('PeerSettings.workflowStep1'), t('PeerSettings.workflowStep1Detail'))}
        {lane('②', 150, t('PeerSettings.workflowStep2'), t('PeerSettings.workflowStep2Detail'))}
        {lane('③', 200, t('PeerSettings.workflowStep3'), t('PeerSettings.workflowStep3Detail'), true)}
      </svg>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{t('PeerSettings.workflowHint')}</p>
    </div>
  )
}
