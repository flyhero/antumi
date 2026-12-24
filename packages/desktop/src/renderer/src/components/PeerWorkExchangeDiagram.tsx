import { t } from '../i18n'

// 设置 → 跨主机节点的产出物协作图（docs/PRD 跨主机智能体团队，FR-03/FR-05）: how a team's work
// artifacts reach the other computer, in the two ways the pairing supports — the git branch
// exchange for code (executor commits on a dedicated branch, the initiator fetches it read-only
// over SSH and merges by hand) and a shared folder for documents and data. Everything reads
// semantic tokens (style attributes only: presentation attributes do not take var()).
export function PeerWorkExchangeDiagram() {
  const line = { stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const
  const detail = { fill: 'var(--text-3)', fontSize: 11 } as const
  const label = { fill: 'var(--text)', fontSize: 12, fontWeight: 600 } as const
  const boxTitle = { fill: 'var(--text)', fontSize: 13, fontWeight: 600 } as const
  const boxHint = { fill: 'var(--text-3)', fontSize: 11 } as const
  const glyph = { fill: 'none', stroke: 'var(--text-muted)', strokeWidth: 1.5 } as const

  // A numbered exchange lane: the arrow, its label above and what it carries below.
  const lane = (no: string, cy: number, labelText: string, detailText: string, fromRight = false) => (
    <g key={no}>
      <text x={198} y={cy - 8} style={label}>{`${no} ${labelText}`}</text>
      <line x1={fromRight ? 556 : 198} y1={cy} x2={fromRight ? 198 : 556} y2={cy} style={line} markerEnd="url(#peer-exchange-arrow)" />
      <text x={198} y={cy + 16} style={detail}>{detailText}</text>
    </g>
  )

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', background: 'var(--surface)', padding: '8px 14px 10px', overflowX: 'auto' }}>
      <p className="settings-row-label" style={{ marginTop: 4 }}>{t('PeerSettings.workExchangeTitle')}</p>
      <svg viewBox="0 0 760 430" role="img" aria-label={t('PeerSettings.workExchangeTitle')} style={{ width: '100%', minWidth: 640, height: 'auto', display: 'block' }}>
        <defs>
          <marker id="peer-exchange-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--text-muted)' }} />
          </marker>
          <marker id="peer-exchange-arrow-rev" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: 'var(--text-muted)' }} />
          </marker>
        </defs>

        {/* 方式一 · Git branch exchange for code. */}
        <text x={12} y={26} style={label}>{t('PeerSettings.workExchangeGit')}</text>
        {[{ x: 12, cx: 97, title: t('PeerSettings.workflowThisDevice'), hints: [t('PeerSettings.workExchangeViewHint')] },
          { x: 578, cx: 663, title: t('PeerSettings.workflowFarDevice'), hints: [t('PeerSettings.workExchangeWriteHint'), t('PeerSettings.workExchangeCommitNote')] }].map(({ x, cx, title, hints }) => (
          <g key={x}>
            <rect x={x} y={40} width={170} height={128} rx="12" style={{ fill: 'var(--fill)', stroke: 'var(--border-2)' }} />
            <rect x={cx - 11} y={56} width={22} height={15} rx="3" style={glyph} />
            <line x1={cx - 18} y1={75} x2={cx + 18} y2={75} style={glyph} />
            <text x={cx} y={108} textAnchor="middle" style={boxTitle}>{title}</text>
            {hints.map((hint, i) => <text key={i} x={cx} y={130 + i * 18} textAnchor="middle" style={boxHint}>{hint}</text>)}
          </g>
        ))}
        {lane('①', 80, t('PeerSettings.workExchangeDispatch'), t('PeerSettings.workExchangeDispatchDetail'))}
        {lane('②', 124, t('PeerSettings.workExchangeResult'), t('PeerSettings.workExchangeResultDetail'), true)}
        {lane('③', 160, t('PeerSettings.workExchangeFetch'), t('PeerSettings.workExchangeFetchDetail'), true)}
        <text x={12} y={204} style={label}>{`④ ${t('PeerSettings.workExchangeMerge')}`}</text>
        <text x={12} y={220} style={detail}>{t('PeerSettings.workExchangeMergeDetail')}</text>

        {/* 方式二 · shared folder for documents and data. */}
        <text x={12} y={258} style={label}>{t('PeerSettings.workExchangeFile')}</text>
        {[{ x: 12, cx: 97, title: t('PeerSettings.workflowThisDevice'), hint: t('PeerSettings.workExchangeViewHint') },
          { x: 578, cx: 663, title: t('PeerSettings.workflowFarDevice'), hint: t('PeerSettings.workExchangeWriteHint') }].map(({ x, cx, title, hint }) => (
          <g key={x}>
            <rect x={x} y={274} width={170} height={96} rx="12" style={{ fill: 'var(--fill)', stroke: 'var(--border-2)' }} />
            <rect x={cx - 11} y={288} width={22} height={15} rx="3" style={glyph} />
            <line x1={cx - 18} y1={307} x2={cx + 18} y2={307} style={glyph} />
            <text x={cx} y={336} textAnchor="middle" style={boxTitle}>{title}</text>
            <text x={cx} y={356} textAnchor="middle" style={boxHint}>{hint}</text>
          </g>
        ))}
        <g>
          <rect x={312} y={294} width={136} height={56} rx="10" style={{ fill: 'var(--fill)', stroke: 'var(--border-2)' }} />
          <rect x={368} y={304} width={24} height={17} rx="3" style={glyph} />
          <text x={380} y={338} textAnchor="middle" style={boxTitle}>{t('PeerSettings.workExchangeSharedDir')}</text>
        </g>
        <line x1={182} y1={322} x2={312} y2={322} style={line} markerEnd="url(#peer-exchange-arrow)" markerStart="url(#peer-exchange-arrow-rev)" />
        <line x1={448} y1={322} x2={578} y2={322} style={line} markerEnd="url(#peer-exchange-arrow)" markerStart="url(#peer-exchange-arrow-rev)" />
        <text x={380} y={396} textAnchor="middle" style={detail}>{t('PeerSettings.workExchangeFileInline')}</text>
      </svg>
      <p className="settings-row-description" style={{ marginTop: 2 }}>{t('PeerSettings.workExchangeHint')}</p>
    </div>
  )
}
