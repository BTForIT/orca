import type { AutomationRun } from '#shared/automations/history/automation-run'
import type { AutomationRunWriter } from './run-history/run-writer'
import { mayStartNow, type PriorityRequest } from './job-admission'
import type { LowPriorityMode } from '#shared/job-priority'

type Host = { getSettings(): { lowPriorityWork?: LowPriorityMode } }
type Activity = boolean | 'suspended'
type Job = {
  id: string
  since: number
  active: (pass: object) => Activity | Promise<Activity>
  start: () => void
  waited?: boolean
  readyAfterWait?: () => boolean
  skipOnHold?: () => void
  waiting?: (pass: object) => 'keep' | 'remove' | 'promote' | Promise<'keep' | 'remove' | 'promote'>
}

function ready(job: Job, slow = false): boolean {
  return (!slow && !job.waited) || job.readyAfterWait?.() !== false
}

const hosts = new WeakMap<Host, LowPriorityWork>()

export function lowPriorityWork(host: Host): LowPriorityWork {
  let queue = hosts.get(host)
  if (!queue) {
    queue = new LowPriorityWork(() => host.getSettings?.().lowPriorityWork ?? 'run')
    hosts.set(host, queue)
  }
  return queue
}

/** The run and dispatch records own recovery. Only their live launch callbacks are held here. */
export class LowPriorityWork {
  onDemand?: () => void
  private recovery: 'unknown' | 'requested' | 'reading' | 'retry' | 'known' = 'unknown'
  private read?: () => Promise<void>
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

  admitAutomation(
    run: AutomationRun,
    request: PriorityRequest,
    runs: AutomationRunWriter,
    job?: Job
  ): Promise<AutomationRun> | undefined {
    if (job) {
      this.enqueue(job, request)
    } else {
      this.recheck(run.id, request)
    }
    const waiting = this.pending.get(run.id)
    if (!waiting) {
      return
    }
    waiting.waited = true
    const mode = this.mode()
    if (run.priorityWait || mode === 'run') {
      return Promise.resolve(run)
    }
    // The guarded writer replaces the pending row synchronously, before its first flush.
    return runs
      .updateRun({ runId: run.id, status: 'pending', lowPriority: true, priorityWait: mode })
      .then((current) => {
        if (current.status !== 'pending' && this.pending.get(run.id) === waiting) {
          this.pending.delete(run.id)
        }
        return current
      })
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
    if (!job || mode === 'run' || mayStartNow(request, mode, this.occupied(1))) {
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

  // A queued automation can lose its window while waiting for its lane.
  deferIfUnavailable(id: string): boolean {
    const job = this.running.get(id)
    if (!job || ready(job)) {
      return false
    }
    this.running.delete(id)
    this.pending.set(id, job)
    this.drain()
    return true
  }

  private launch(job: Job, slow = false): void {
    if (!ready(job, slow)) {
      return
    }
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

  start(read?: () => Promise<void>): void {
    this.read = read
    if (!read) {
      this.recovery = 'known'
    } else if (this.recovery !== 'requested') {
      this.recovery = 'unknown'
    }
    this.drain()
  }

  stop(): void {
    this.read = undefined
    this.recovery = 'unknown'
  }

  get recoveryStarted(): boolean {
    return this.recovery !== 'unknown'
  }

  // A saved plan may need a launch even in Run. The restart reporter never waits on this.
  requestRecovery(): void {
    if (this.recovery !== 'unknown' && this.recovery !== 'requested') {
      return
    }
    const read = this.read
    if (!read) {
      this.recovery = 'requested'
      this.onDemand?.()
      return
    }
    this.recovery = 'reading'
    void read().then(
      () => {
        if (this.read === read) {
          this.recovery = 'known'
          this.drain()
        }
      },
      (error) => {
        if (this.read === read) {
          this.recovery = 'retry'
          console.warn('[priority] Could not recover workers', error)
        }
      }
    )
  }

  retryRecovery(): void {
    if (this.recovery === 'retry') {
      this.recovery = 'requested'
      this.requestRecovery()
    }
  }

  private occupied(own: number): boolean {
    return this.recovery !== 'known' || this.running.size > own
  }

  get needsRefresh(): boolean {
    return this.suspended.size > 0 && this.mode() === 'slow'
  }

  async refreshSuspended(): Promise<void> {
    await this.observe(this.suspended, [...this.suspended], {})
  }

  drain(): void {
    if (this.recovery === 'requested' || (this.recovery === 'unknown' && this.mode() !== 'run')) {
      this.requestRecovery()
    }
    if (this.needsRefresh && this.pending.size && !this.occupied(0)) {
      void this.refreshSuspended().then(() => this.admit())
    } else {
      this.admit()
    }
  }

  private admit(): void {
    for (const job of [...this.pending.values()].sort((a, b) => a.since - b.since)) {
      if (!this.pending.has(job.id)) {
        continue
      }
      const mode = this.mode()
      if (!mayStartNow({ priority: 'low' }, mode, this.occupied(0))) {
        if (mode === 'slow') {
          return
        }
        if (job.skipOnHold) {
          this.pending.delete(job.id)
          job.skipOnHold()
        }
        continue
      }
      this.launch(job, mode === 'slow')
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
      let action
      try {
        action = await job.waiting(pass)
      } catch (error) {
        console.warn('[priority] Could not check waiting job', error)
        continue
      }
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
