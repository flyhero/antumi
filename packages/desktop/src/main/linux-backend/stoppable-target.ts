import type { LinuxTarget } from './linux-target'

// Installing and starting a backend for a host the user may switch off meanwhile. What runs there as
// they do is left to finish, since cutting an install short is what leaves half of one behind, and
// nothing after it is begun.

export class HostStoppedError extends Error {}

export function untilStopped(target: LinuxTarget, stop: AbortSignal | undefined): LinuxTarget {
  if (!stop) return target
  return {
    async run(argv, options) {
      throwIfStopped(stop)
      return target.run(argv, options)
    },
    spawn(argv, options) {
      throwIfStopped(stop)
      return target.spawn(argv, options)
    },
    // Not held back: it ends the step in which an older daemon or core was asked to leave, and stopping
    // in between would leave the machine with no backend at all, worse than it was found.
    launch: (name, argv, env) => target.launch(name, argv, env)
  }
}

export function throwIfStopped(stop: AbortSignal | undefined): void {
  if (stop?.aborted) throw new HostStoppedError('the host was let go of')
}
