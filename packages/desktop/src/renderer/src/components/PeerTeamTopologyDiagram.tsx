import { t } from '../i18n'

// 设置 → 跨主机节点的团队协作拓扑图（docs/PRD 跨主机智能体团队）: how a cross-host team talks —
// a leader star. Every cross-host message (dispatch, steer, result back, approval) is relayed by
// the leader; members have no direct channel to each other and only see each other's edits in a
// shared workspace. Everything reads semantic tokens (style attributes only: presentation
// attributes do not take var()).
export function PeerTeamTopologyDiagram() {
  const line = { stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const
  const dashed = { stroke: 'var(--text-3)', strokeWidth: 1, strokeDasharray: '4 4' } as const
  const cross = { stroke: 'var(--danger)', strokeWidth: 1.5 } as const
  const detail = { fill: 'var(--text-3)', fontSize: 11 } as const
  const boxTitle = { fill: 'var(--text)', fontSize: 13, fontWeight: 600 } as const
  const boxHint = { fill: 'var(--text-3)', fontSize: 11 } as const
  const glyph = { fill: 'none', stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const

  // One team member as a box: a person glyph, the name and which host it runs on.
  const personBox = (cx: number, y: number, title: string, hint: string, key: string) => (
    <g key={key}>
      <rect x={cx - 80} y={y} width={160} height={72} rx="12" style={{ fill: 'var(--fill)', stroke: 'var(--border-2)' }} />
      <circle cx={cx} cy={y + 16} r={5} style={glyph} />
      <path d={`M ${cx - 9} ${y + 34} a 9 9 0 0 1 18 0`} style={glyph} />
      <text x={cx} y={y + 50} textAnchor="middle" style={boxTitle}>{title}</text>
      <text x={cx} y={y + 64} textAnchor="middle" style={boxHint}>{hint}</text>
    </g>
  )

  const members = [
    { cx: 110, name: t('PeerSettings.topologyMemberA') },
    { cx: 380, name: t('PeerSettings.topologyMemberB') },
    { cx: 650, name: t('PeerSettings.topologyMemberC') }
  ]

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', background: 'var(--surface)', padding: '8px 14px 10px', overflowX: 'auto' }}>
      <p className="settings-row-label" style={{ marginTop: 4 }}>{t('PeerSettings.topologyTitle')}</p>
      <svg viewBox="0 0 760 344" role="img" aria-label={t('PeerSettings.topologyTitle')} style={{ width: '100%', minWidth: 640, height: 'auto', display: 'block' }}>
        <defs>
          <marker id="peer-topology-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--text-muted)' }} />
          </marker>
          <marker id="peer-topology-arrow-rev" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--text-muted)' }} />
          </marker>
        </defs>

        {personBox(380, 44, t('PeerSettings.topologyLeader'), t('PeerSettings.topologyLeaderHint'), 'leader')}
        {members.map(({ cx, name }) => personBox(cx, 200, name, t('PeerSettings.topologyMemberHint'), name))}

        {members.map(({ cx }) => (
          <line key={cx} x1={380} y1={116} x2={cx} y2={200} style={line} markerEnd="url(#peer-topology-arrow)" markerStart="url(#peer-topology-arrow-rev)" />
        ))}
        <text x={390} y={144} style={detail}>{t('PeerSettings.topologyDispatchLabel')}</text>
        <text x={390} y={162} style={detail}>{t('PeerSettings.topologyResultLabel')}</text>

        {([[190, 300], [460, 570]] as const).map(([from, to]) => {
          const mid = (from + to) / 2
          return (
            <g key={from}>
              <line x1={from} y1={236} x2={to} y2={236} style={dashed} />
              <line x1={mid - 5} y1={231} x2={mid + 5} y2={241} style={cross} />
              <line x1={mid + 5} y1={231} x2={mid - 5} y2={241} style={cross} />
            </g>
          )
        })}

        <line x1={16} y1={302} x2={52} y2={302} style={line} markerEnd="url(#peer-topology-arrow)" markerStart="url(#peer-topology-arrow-rev)" />
        <text x={60} y={302} style={detail}>{t('PeerSettings.topologyLegendLeader')}</text>
        <line x1={16} y1={324} x2={52} y2={324} style={dashed} />
        <text x={60} y={324} style={detail}>{t('PeerSettings.topologyLegendMembers')}</text>
      </svg>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{t('PeerSettings.topologyHint')}</p>
    </div>
  )
}
