import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react-native'
import type { RepoChanges } from '@antumi/protocol'
import { strings, t } from '../i18n'
import { folderName } from '../labels'
import { taskChanges, useSession } from '../session'
import { Button, ListGroup, ListRow, Muted } from './ui'

export function TaskChanges({ id }: { id: string }) {
  const welcome = useSession((s) => s.welcome)
  const online = useSession((s) => s.status === 'online')
  const [changes, setChanges] = useState<RepoChanges[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!online) { setLoading(false); return }
    let live = true
    setLoading(true)
    void taskChanges(id).then((found) => {
      if (live) { setChanges(found); setLoading(false) }
    })
    return () => { live = false }
  }, [id, online, welcome, revision])
  const repos = changes?.filter((repo) => repo.branch || repo.commits.length || repo.files.length) ?? []
  return <>
    <ListGroup title={t('taskChanges')}>
      {repos.map((repo) => <RepoSummary key={repo.path} repo={repo} />)}
      {repos.length === 0 ? <ListRow title={t(loading ? 'changesLoading' : changes ? 'changesNone' : online ? 'changesUnavailable' : 'offline')} /> : null}
    </ListGroup>
    {online ? <Button label={t('changesRefresh')} icon={RefreshCw} busy={loading} onPress={() => setRevision((each) => each + 1)} /> : null}
  </>
}

function RepoSummary({ repo }: { repo: RepoChanges }) {
  const [expanded, setExpanded] = useState(false)
  const [limit, setLimit] = useState(30)
  const totals = repo.files.reduce(({ plus, minus }, file) => ({ plus: plus + (file.additions ?? 0), minus: minus + (file.deletions ?? 0) }), { plus: 0, minus: 0 })
  const count = t('taskRepoSummary', { commits: repo.commits.length, files: repo.files.length })
  const knownCounts = repo.files.some((file) => file.additions !== null || file.deletions !== null)
  return <>
    <ListRow title={[folderName(repo.path), repo.branch].filter(Boolean).join(' · ')} subtitle={knownCounts ? `${count} · +${totals.plus} −${totals.minus}` : count}
      onPress={repo.commits.length || repo.files.length ? () => setExpanded((each) => !each) : undefined} />
    {expanded ? <>
      {repo.commits.slice(0, limit).map(({ sha, subject }) => <ListRow key={sha} title={subject} subtitle={`${t('changesCommits')} · ${sha.slice(0, 7)}`} />)}
      {repo.files.slice(0, limit).map((file) => <ListRow key={file.path} title={file.path} subtitle={[
        strings.taskChangeKind[file.kind], file.oldPath, file.additions !== null && file.deletions !== null ? `+${file.additions} −${file.deletions}` : null
      ].filter(Boolean).join(' · ')} />)}
      {Math.max(repo.files.length, repo.commits.length) > limit ? <Button label={t('taskMoreChanges')} onPress={() => setLimit((each) => each + 30)} /> : null}
      {repo.base ? <Muted>{t('taskChangesBase', { id: repo.base })}</Muted> : null}
    </> : null}
  </>
}
