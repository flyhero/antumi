import type { ReactNode } from 'react'
import type { RecommendedSkillRepo, SkillSearchResult } from '@antumi/protocol'
import { getLanguage, t } from '../i18n'
import { BoltIcon, DownloadIcon, ExternalIcon, TagIcon } from './icons'
import { MarketLogo } from './MarketCardHead'
import { MarketDetailDialog, MarketDetailHero } from './MarketDetailDialog'

// A repository of skills before it is installed: whose it is and which skills come with it. A
// search result has no description, and names only the skills that matched.
export function SkillDetailDialog({ repo, name, action, refusal, onClose }: {
  repo: RecommendedSkillRepo | SkillSearchResult
  name: string
  action: ReactNode
  refusal: string | null
  onClose: () => void
}) {
  const found = 'source' in repo
  return <MarketDetailDialog title={t('SkillsSettingsSection.details')} refusal={refusal} onClose={onClose}>
    <MarketDetailHero logo={<MarketLogo icon={<BoltIcon />} identity={repo.url} />} name={name}
      meta={<a className="skill-repository-link" href={repo.url} target="_blank" rel="noreferrer">
        <span>{found ? repo.source : repo.url.replace(/^https:\/\//, '')}</span><ExternalIcon />
      </a>}
      action={action} description={found ? null : repo.description}
      links={!found && repo.homepage !== repo.url && <a href={repo.homepage} target="_blank" rel="noreferrer">{t('McpDiscover.docs')}<ExternalIcon /></a>} />
    <dl className="market-stats">
      {found
        ? repo.installs > 0 && <div><dt><DownloadIcon />{t('SkillsSettingsSection.installsLabel')}</dt><dd>{repo.installs.toLocaleString(getLanguage())}</dd></div>
        : <div><dt><TagIcon />{t('SkillsSettingsSection.license')}</dt><dd>{repo.license}</dd></div>}
      <div><dt><BoltIcon />{t('SkillsSettingsSection.skills')}</dt><dd>{found ? t('SkillsSettingsSection.matchingCount', { count: repo.skills.length }) : t('SkillsSettingsSection.includedCount', { count: repo.skills.length })}</dd></div>
    </dl>
    <section className="plugin-market-detail-access">
      <p className="settings-note">{t('SkillsSettingsSection.installsWholeRepository')}</p>
      <p className="settings-note">{t('SkillsSettingsSection.installSafety')}</p>
      <div className="settings-skill-chips">{repo.skills.map((skill) => <span key={skill} className="settings-skill-chip">{skill}</span>)}</div>
    </section>
  </MarketDetailDialog>
}
