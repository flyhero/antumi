import { z } from 'zod'

// What is so of the plugins as a whole (plugins.state), beside each one's PluginInfo.
export const PluginsState = z.object({
  // The one switch over them all is off (plugins.setAllOff, feature plugin-all-off): none runs and none
  // offers anything, whatever its own switch says (PluginInfo.ownEnabled). Absent: it is not.
  allOff: z.boolean().optional(),
  // The records file could not be read: no plugin is loaded, the file and everything of theirs are
  // left as they are, and installs and changes are refused until it can be read at a later start.
  // cause: a newer Antumi wrote it, or anything else (broken); detail: what was wrong, as core found it.
  unreadable: z.object({ file: z.string().max(4096), cause: z.enum(['newer', 'broken']).catch('broken'), detail: z.string().max(500) }).optional()
})
export type PluginsState = z.infer<typeof PluginsState>
