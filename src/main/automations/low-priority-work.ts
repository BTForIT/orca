import type { LowPriorityMode } from '#shared/job-priority'

type Host = { getSettings(): { lowPriorityWork?: LowPriorityMode } }
type Job = {
  id: string
  since: number
  active: () => boolean | Promise<boolean>
  start: () => void
  skipOnHold?: () => void
  waiting?: () => 'keep' | 'remove' | 'promote' | Promise<'keep' | 'remove' | 'promote'>
}

const hosts = new WeakMap<Host, LowPriorityWork>()

export function lowPriorityWork(host: Host): LowPriorityWork {
  let queue = hosts.get(host)
  if (!queue) {
    queue = new LowPriorityWork(() => host.getSettings().lowPriorityWork ?? 'run')
    hosts.set(host, queue)
  }
  return queue
}

/** The run and dispatch records own recovery. Only their live launch callbacks are held here. */
export class LowPriorityWork {
  onDemand?: () => void
  private restoring = false
  private readonly pending = new Map<string, Job>()
  private readonly running = new Map<string, Job>()

  constructor(readonly mode: () => LowPriorityMode) {}

  has(id: string): boolean {
    return this.pending.has(id) || this.running.has(id)
  }

  get waiting(): number {
    return this.pending.size
  }

  enqueue(job: Job, bypass = false): boolean {
    if (this.running.has(job.id)) {
      return false
    }
    this.pending.set(job.id, job)
    this.onDemand?.()
    if (bypass) {
      this.launch(job)
    } else {
      this.drain()
    }
    return this.pending.has(job.id)
  }

  track(job: Job): void {
    this.running.set(job.id, job)
  }

  private launch(job: Job): void {
    this.pending.delete(job.id)
    this.track(job)
    job.start()
  }

  forget(id: string): void {
    this.pending.delete(id)
    this.running.delete(id)
  }

  finish(id: string): void {
    this.forget(id)
    this.drain()
  }

  async restore(read: () => Promise<void>): Promise<void> {
    // Recover all three kinds before choosing the oldest waiting job.
    this.restoring = true
    try {
      await read()
    } finally {
      this.restoring = false
      this.drain()
    }
  }

  drain(): void {
    if (this.restoring) {
      return
    }
    for (const job of [...this.pending.values()].sort((a, b) => a.since - b.since)) {
      if (!this.pending.has(job.id)) {
        continue
      }
      const mode = this.mode()
      if (mode === 'hold') {
        if (job.skipOnHold) {
          this.pending.delete(job.id)
          job.skipOnHold()
        }
        continue
      }
      if (mode === 'slow' && this.running.size > 0) {
        return
      }
      this.launch(job)
    }
  }

  async tick(): Promise<void> {
    for (const [id, job] of this.pending) {
      if (!job.waiting) {
        continue
      }
      const action = await job.waiting()
      if (this.pending.get(id) !== job) {
        continue
      }
      if (action === 'remove') {
        this.pending.delete(id)
      } else if (action === 'promote') {
        this.launch(job)
      }
    }
    for (const [id, job] of this.running) {
      try {
        if (!(await job.active()) && this.running.get(id) === job) {
          this.running.delete(id)
        }
      } catch (error) {
        console.warn('[priority] Could not observe job', error)
      }
    }
    this.drain()
  }
}
