import type { PluginPages } from '@antumi/plugin-sdk'
import type { TaskRows } from './task-row.js'

export const SHOWN_TASKS = 200
const basename = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

// One object per page in the manifest, one function per method the page calls. Each call is a new
// process: keep nothing in module variables.
export const pages: PluginPages = {
  tasks: {
    async list(_params, { host }): Promise<TaskRows> {
      const { tasks, total } = await host.call('tasks.list', { limit: SHOWN_TASKS })
      return {
        total,
        rows: tasks.map((task) => ({
          id: task.id, title: task.title, status: task.status, awaitingInput: task.awaitingInput,
          projects: task.projects.map((project) => basename(project.path))
        }))
      }
    }
  }
}
