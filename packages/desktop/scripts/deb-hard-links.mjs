import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// A hard link inside a deb cannot be unpacked where /opt and /usr are separate mounts (Deepin 25):
// dpkg fails with EXDEV. `dpkg-deb -c` marks a hard link with a leading `h`.
export function debHardLinks(listing) {
  return listing.split('\n').filter((line) => line.startsWith('h'))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const deb = process.argv[2]
  if (!deb) throw new Error('usage: node deb-hard-links.mjs <file.deb>')
  const links = debHardLinks(execFileSync('dpkg-deb', ['-c', deb], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }))
  if (links.length > 0) {
    console.error(`${deb} holds hard links, which fail to unpack across mount points:\n${links.join('\n')}`)
    process.exit(1)
  }
  console.log(`${deb}: no hard links`)
}
