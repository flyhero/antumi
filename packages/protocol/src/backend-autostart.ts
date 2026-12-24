import { z } from 'zod'

// Whether the backend on a server starts again by itself after the server restarts
// (docs/REMOTE.md, 开机自启).
export const BackendAutostart = z.object({
  // False where core was not put there by a desktop over SSH, or the system has no systemd.
  supported: z.boolean(),
  enabled: z.boolean(),
  // Whether systemd runs this user's services with nobody logged in, which starting at boot needs.
  lingering: z.boolean(),
  // That user, for the command an administrator allows it with.
  user: z.string()
})
export type BackendAutostart = z.infer<typeof BackendAutostart>
