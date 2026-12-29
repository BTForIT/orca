import { mayStartNow, type PriorityRequest } from './job-admission'
import type { LowPriorityMode } from '#shared/job-priority'

type Host = { getSettings(): { lowPriorityWork?: LowPriorityMode } }
type Activity = boolean | 'suspended'
type Job = {
  id: string
  since: number
  active: (pass: object) => Activity | Promise<Activity>
  start: () => void
  skipOnHold?: () => void
  waiting?: (pass: object) => 'keep' | 'remove' | 'promote' | Promise<'keep' | 'remove' | 'promote'>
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
  private readonly suspended = new Map<string, Job>()

  constructor(readonly mode: () => LowPriorityMode) {}

  has(id: string): boolean {
    return this.pending.has(id) || this.running.has(id) || this.suspended.has(id)
  }

  get idle(): boolean {
    return this.pending.size === 0 && this.running.size === 0 && this.suspended.size === 0
  }

  get waiting(): number {
    return this.pending.size
  }

  enqueue(job: Job, request: PriorityRequest = { priority: 'low' }): boolean {
    if (this.running.has(job.id) || this.suspended.has(job.id)) {
      return false
    }
    this.pending.set(job.id, job)
    this.onDemand?.()
    if (request.claimed || request.ownerRun || request.priority !== 'low') {
      this.launch(job)
    } else {
      this.drain()
    }
    return this.pending.has(job.id)
  }

  // A lane or an item read can outlive admission. Restore the original arrival time on deferral.
  recheck(id: string, request: PriorityRequest): 'hold' | 'slow' | undefined {
    const job = this.running.get(id)
    const mode = this.mode()
    if (!job || mode === 'run' || mayStartNow(request, mode, this.running.size > 1)) {
      return
    }
    this.running.delete(id)
    this.pending.set(id, job)
    return mode
  }

  promote(id: string): void {
    const job = this.pending.get(id)
    if (job) {
      this.launch(job)
    }
  }

  track(job: Job, suspended = false): void {
    const entries = suspended ? this.suspended : this.running
    entries.set(job.id, job)
  }

  private launch(job: Job): void {
    this.pending.delete(job.id)
    this.track(job)
    job.start()
  }

  forget(id: string): void {
    this.pending.delete(id)
    this.running.delete(id)
    this.suspended.delete(id)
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

  get needsRefresh(): boolean {
    return this.suspended.size > 0 && this.mode() === 'slow'
  }

  async refreshSuspended(): Promise<void> {
    await this.observe(this.suspended, [...this.suspended], {})
  }

  drain(): void {
    if (this.needsRefresh && this.pending.size && !this.running.size && !this.restoring) {
      void this.refreshSuspended().then(() => this.admit())
    } else {
      this.admit()
    }
  }

  private admit(): void {
    if (this.restoring) {
      return
    }
    for (const job of [...this.pending.values()].sort((a, b) => a.since - b.since)) {
      if (!this.pending.has(job.id)) {
        continue
      }
      const mode = this.mode()
      if (!mayStartNow({ priority: 'low' }, mode, this.running.size > 0)) {
        if (mode === 'slow') {
          return
        }
        if (job.skipOnHold) {
          this.pending.delete(job.id)
          job.skipOnHold()
        }
        continue
      }
      this.launch(job)
    }
  }

  async tick(): Promise<void> {
    const pass = {}
    const running = [...this.running]
    const suspended = [...this.suspended]
    // A provisional promotion may requeue itself while the item read is in flight.
    const pending = [...this.pending]
    for (const [id, job] of pending) {
      if (!job.waiting) {
        continue
      }
      const action = await job.waiting(pass)
      if (this.pending.get(id) !== job) {
        continue
      }
      if (action === 'remove') {
        this.pending.delete(id)
      } else if (action === 'promote') {
        this.launch(job)
      }
    }
    await this.observe(this.running, running, pass)
    await this.observe(this.suspended, suspended, pass)
    this.admit()
  }

  private async observe(
    source: Map<string, Job>,
    entries: [string, Job][],
    pass: object
  ): Promise<void> {
    for (const [id, job] of entries) {
      let activity: Activity
      try {
        activity = await job.active(pass)
      } catch (error) {
        console.warn('[priority] Could not observe job', error)
        activity = true
      }
      if (source.get(id) !== job) {
        continue
      }
      source.delete(id)
      if (activity) {
        this.track(job, activity === 'suspended')
      }
    }
  }
}
