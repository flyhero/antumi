import { ListTodo } from 'lucide-react-native'
import { TaskForm } from '../components/task-form'
import { EmptyState, Screen } from '../components/ui'
import { t } from '../i18n'
import { pop } from '../navigation'
import { useSession } from '../session'

export function TaskEditScreen({ id }: { id: string }) {
  const task = useSession((s) => s.tasks[id])
  return <Screen title={t('editTask')} subtitle={task?.title} onBack={pop}>
    {task ? <TaskForm key={id} task={task} /> : <EmptyState icon={ListTodo} title={t('taskGone')} />}
  </Screen>
}
