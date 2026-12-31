import { z } from 'zod'

export const protectedFolders = ['documents', 'desktop', 'downloads'] as const
export const macPermissions = [...protectedFolders, 'disk', 'microphone', 'screen'] as const
export const MacPermission = z.enum(macPermissions)
export type MacPermission = z.infer<typeof MacPermission>
export type ProtectedFolder = typeof protectedFolders[number]
export function isProtectedFolder(key: MacPermission): key is ProtectedFolder {
  return key === 'documents' || key === 'desktop' || key === 'downloads'
}

export const PermissionCommand = z.union([
  z.enum(['resume', 'manage', 'refresh', 'finish']),
  z.strictObject({ action: z.enum(['request', 'settings', 'reset']), key: MacPermission })
])
export type PermissionCommand = z.infer<typeof PermissionCommand>

const Access = z.enum(['unknown', 'prompt', 'granted', 'blocked', 'unavailable', 'restricted'])
export type Access = z.infer<typeof Access>
export const PermissionView = z.object({
  selected: MacPermission.optional(),
  access: z.record(MacPermission, Access),
  canReset: z.boolean(),
  error: z.enum(['open', 'reset', 'request']).optional()
})
export type PermissionView = z.infer<typeof PermissionView>
