import { expect, it } from 'vitest'
import { changedHostKey } from './changed-host-key'

// As OpenSSH 10.5 prints it.
const changed = (name: string, file: string) => `@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@
@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @
@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@
IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!
Someone could be eavesdropping on you right now (man-in-the-middle attack)!
It is also possible that a host key has just been changed.
The fingerprint for the ED25519 key sent by the remote host is
SHA256:2c1ppZL90QXZDmoMHjRA2yRAq0rPYCeg/ofTnwlNPag.
Please contact your system administrator.
Add correct host key in ${file} to get rid of this message.
Offending ED25519 key in ${file}:12
Host key for ${name} has changed and you have requested strict checking.
Host key verification failed.
`

it('reads the name and the file ssh has the old key under', () => {
  expect(changedHostKey(changed('box.example.com', '/home/me/.ssh/known_hosts'), '/home/me')).toEqual({ name: 'box.example.com', file: null })
  expect(changedHostKey(changed('[box]:2222', '/home/me/.ssh/work hosts').replaceAll('\n', '\r\n'), '/home/me')).toEqual({ name: '[box]:2222', file: '/home/me/.ssh/work hosts' })
  expect(changedHostKey(changed('10.0.0.7', 'C:\\Users\\Me/.ssh/known_hosts'), 'C:\\Users\\Me')).toEqual({ name: '10.0.0.7', file: null })
})

it('knows it by its last lines, or by the banner alone', () => {
  expect(changedHostKey(changed('box', '/etc/ssh/ssh_known_hosts').slice(-150), '/home/me')).toMatchObject({ name: 'box' })
  expect(changedHostKey('@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @')).toEqual({ name: null, file: null })
})

it('takes no name or file that a shell would run', () => {
  expect(changedHostKey(changed('$(id)', '/tmp/"; id; "'), '/home/me')).toEqual({ name: null, file: null })
})

it('is null for a key ssh has never seen', () => {
  for (const said of ['Host key verification failed.\r\n', 'No ED25519 host key is known for box and you have requested strict checking.\nHost key verification failed.\n', 'dev@box: Permission denied (publickey).']) expect(changedHostKey(said)).toBeNull()
})
