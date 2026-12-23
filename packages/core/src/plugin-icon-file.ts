import { readFile } from 'node:fs/promises'
import { MAX_PLUGIN_ICON_BYTES, pngProblem, svgProblem, type PluginIconImage } from '@antumi/protocol'
import { packageEntry, packagePath } from './plugin-package-path'

export { pngProblem, svgProblem }

// The logo a manifest's icon names, checked and as the data URL clients draw. Throws why it is
// refused, which makes the package invalid as any other bad file in it does.
export async function readIconFile(root: string, relative: string): Promise<PluginIconImage> {
  const label = `插件图标 ${relative}`
  const info = await packageEntry(root, relative)
  if (!info?.isFile()) throw new Error(`找不到${label}`)
  if (info.size > MAX_PLUGIN_ICON_BYTES) throw new Error(`${label} 超过 ${MAX_PLUGIN_ICON_BYTES / 1024} KiB`)
  const data = await readFile(packagePath(root, relative))
  if (data.length > MAX_PLUGIN_ICON_BYTES) throw new Error(`${label} 超过 ${MAX_PLUGIN_ICON_BYTES / 1024} KiB`)
  const png = relative.endsWith('.png')
  const problem = png ? pngProblem(data) : svgProblem(data)
  if (problem) throw new Error(`${label}${problem}`)
  return { data: `data:image/${png ? 'png' : 'svg+xml'};base64,${data.toString('base64')}` }
}
