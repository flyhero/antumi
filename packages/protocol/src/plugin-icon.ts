import { z } from 'zod'

// One SVG path in the host's text colour, never plugin-supplied markup or a remote image: a package
// stays text the market's scan reads, and nothing is fetched to show it. A stroke on a 20px grid, or
// with fill, a solid shape on the 24px grid brand marks come on (Simple Icons), so one drops in as is.
export const PluginIcon = z.object({ path: z.string().min(1).max(2048).regex(/^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE+.,\s-]+$/), fill: z.boolean().optional() })
export type PluginIcon = z.infer<typeof PluginIcon>
