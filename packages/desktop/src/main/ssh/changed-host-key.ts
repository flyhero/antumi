import { homedir } from 'node:os'
import type { ChangedHostKey } from '../../shared/backend-location'

// ssh prints what a server says before login too, and these end up in a command the user copies:
// nothing a shell would read as more than a name.
const PLAIN_NAME = /^[\w.:%[\]-]+$/
const PLAIN_FILE = /^[^"'`$%!\n]+$/

const slashed = (path: string) => path.replaceAll('\\', '/').toLowerCase()

// What ssh says of a server whose key is another than the one on record, which it refuses in a terminal
// as well until the old one is removed; null where it only does not know the key. The name is as the
// record has it: the real address of an alias, `[box]:2222` for a port of its own.
export function changedHostKey(stderr: string, home = homedir()): ChangedHostKey | null {
  const name = /^Host key for (\S+) has changed/m.exec(stderr)?.[1]
  const file = /^Offending \S+ key in (.+):\d+\s*$/m.exec(stderr)?.[1]
  if (!name && !file && !stderr.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')) return null
  // ssh-keygen looks in this one by itself.
  const usual = !file || slashed(file) === slashed(`${home}/.ssh/known_hosts`)
  return { name: name && PLAIN_NAME.test(name) ? name : null, file: !usual && PLAIN_FILE.test(file) ? file : null }
}
