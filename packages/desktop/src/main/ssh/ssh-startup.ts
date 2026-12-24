import type { SshBackendProblem, SshStartupProgress, SshStartupStage } from '../../shared/backend-location'

// How far one server's startup has got, kept so a window that opens midway through is told too.
export class SshStartup {
  private current: SshStartupProgress | null = null

  constructor(private readonly publish: (progress: SshStartupProgress) => void) {}

  progress(): SshStartupProgress | null {
    return this.current
  }

  stage(host: string, stage: SshStartupStage): void {
    const step = { stage, at: Date.now() }
    const current = this.current
    this.set({
      host,
      steps: stage === 'probe' || !current ? [step] : [...current.steps, step],
      failure: null,
      tunnelError: null
    })
  }

  // The tunnel is up and a window is about to connect through it.
  connecting(): void {
    const progress = this.current
    if (progress?.steps.at(-1)?.stage === 'tunnel') this.stage(progress.host, 'connect')
  }

  failed(problem: SshBackendProblem): void {
    if (this.current) this.set({ ...this.current, failure: { problem, at: Date.now() } })
  }

  tunnelError(detail: string | null): void {
    const progress = this.current
    const stage = progress?.steps.at(-1)?.stage
    if (progress && (stage === 'tunnel' || stage === 'connect') && detail !== progress.tunnelError) {
      this.set({ ...progress, tunnelError: detail })
    }
  }

  private set(progress: SshStartupProgress): void {
    this.current = progress
    this.publish(progress)
  }
}
