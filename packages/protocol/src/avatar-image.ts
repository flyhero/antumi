import { z } from 'zod'

// A picture the user uploaded for a saved agent or a team (feature avatar-images). Core keeps it
// under the SHA-256 of its bytes and everything else carries that id alone: profiles and teams
// travel whole in conversation and run snapshots.
export const AvatarImageId = z.string().regex(/^[0-9a-f]{64}$/)
export type AvatarImageId = z.infer<typeof AvatarImageId>

// The side a client scales a picture to, the largest core takes, and the most bytes it keeps of one.
export const AVATAR_IMAGE_SIDE = 256
export const MAX_AVATAR_IMAGE_SIDE = 512
export const MAX_AVATAR_IMAGE_BYTES = 192 * 1024
export const AvatarImageData = z.string().min(1).max(Math.ceil(MAX_AVATAR_IMAGE_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/)
