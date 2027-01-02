import type { CSSProperties, ReactElement } from 'react'
import { useAvatarImage } from '../avatar-image'

// An uploaded picture, or what stands in until it is here. Mounted only for one that has a picture,
// so a face or badge without one asks nothing of its host.
export function AvatarPicture({ image, fallback, className, small, style }: { image: string; fallback: ReactElement; className: string; small?: boolean | undefined; style?: CSSProperties }) {
  const url = useAvatarImage(image)
  if (!url) return fallback
  return <img className={className} data-picture="" data-small={small || undefined} style={style} src={url} alt="" draggable={false} />
}
