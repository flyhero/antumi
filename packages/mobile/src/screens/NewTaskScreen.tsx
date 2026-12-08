import { TaskForm } from '../components/task-form'
import { Screen } from '../components/ui'
import { t } from '../i18n'
import { pop } from '../navigation'

export function NewTaskScreen({ profileId }: { profileId?: string }) {
  return <Screen title={t('newTask')} onBack={pop}><TaskForm profileId={profileId} /></Screen>
}
