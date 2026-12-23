import { useId } from 'react'
import appIcon from '../../../../build/icon.png'
import './bridge-celebration.css'

const spark = 'M0 -6Q.8 -.8 5 0Q.8 .8 0 6Q-.8 .8 -5 0Q-.8 -.8 0 -6'
const heart = 'M0 5L-4 1C-8-4 -2-6 0-3C2-6 8-4 4 1Z'

export function BridgeCelebration() {
  const fog = useId()
  return (
    <div className="bridge-sky" aria-hidden="true">
      <svg viewBox="0 0 448 166">
        <defs>
          <linearGradient id={fog} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".25" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g fill="none" stroke="currentColor">
          <circle cx="224" cy="78" r="96" opacity=".08" />
          <circle cx="224" cy="78" r="65" opacity=".14" />
          <circle cx="224" cy="76" r="45" opacity=".24" />
          <circle cx="224" cy="76" r="52" className="bridge-ripple" />
        </g>
        <g fill={`url(#${fog})`}>
          <path d="M0 84L38 106 74 95 112 122 152 108 208 136 281 111 305 121 356 88 380 98 421 73 448 90V165H0Z" />
          <path d="M0 113L42 92 98 129 123 122 215 153 264 142 331 117 358 128 415 102 448 121V163H0Z" />
          <path d="M0 119L66 138 102 132 171 156 312 151 364 135 387 139 448 113V166H0Z" />
        </g>
        <g fill="currentColor">
          <path d={spark} transform="translate(115 47)" />
          <path d={spark} transform="translate(307 38)" />
          <path d={spark} transform="translate(276 113)" />
          <path d={spark} transform="translate(155 107)" />
          <circle cx="136" cy="56" r="1.6" /><circle cx="333" cy="54" r="2" />
        </g>
        <g fill="none" stroke="currentColor" strokeLinecap="round">
          {['M93 102 Q150 44 224 74', 'M355 102 Q298 44 224 74'].map(d => (
            <g key={d}>
              <path d={d} strokeDasharray="2 5" strokeWidth="1.6" />
              <path d={d} pathLength="100" className="bridge-signal" />
            </g>
          ))}
        </g>
        <g fill="var(--surface)" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <g className="bridge-phone">
            <rect x="80" y="84" width="24" height="40" rx="5" /><path d="M89 119h6" />
          </g>
          <g className="bridge-computer">
            <rect x="337" y="88" width="37" height="26" rx="3" /><path d="M337 114h37l5 5h-47Z" />
          </g>
        </g>
        <g transform="translate(224 76)" className="bridge-sparks">
          {Array.from({ length: 32 }, (_, i) => (
            <path key={i} d={i % 7 ? spark : heart}
              style={{ transform: `translate(${(80 + i % 5 * 15) * Math.cos(i * 2.4)}px, ${60 * Math.sin(i * 2.4)}px)` }} />
          ))}
        </g>
        <image href={appIcon} x="182" y="34" width="84" height="84" />
      </svg>
    </div>
  )
}
