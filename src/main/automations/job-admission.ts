import type { JobPriority, LowPriorityMode } from '#shared/job-priority'

export type PriorityRequest = { priority?: JobPriority; claimed?: boolean; ownerRun?: boolean }

export function mayStartNow(
  job: PriorityRequest,
  mode: LowPriorityMode,
  occupied: boolean
): boolean {
  return (
    job.claimed === true ||
    job.ownerRun === true ||
    job.priority !== 'low' ||
    mode === 'run' ||
    (mode === 'slow' && !occupied)
  )
}

type ActiveJob =
  | { kind: 'look'; startedAt?: number; endedAt?: number }
  | { kind: 'automation'; status: string; lowPriority?: boolean; waitingForPerson?: boolean }
  | {
      kind: 'worker'
      state: string
      stage: string | null
      lowPriority: boolean
      presence?: string | null
      fence?: string | null
      waitingForPerson?: boolean
      stale?: boolean
    }

const submitted = new Set([
  'dispatch_input',
  'turn_observation',
  'turn_start_unobserved',
  'agent_starting'
])

export function holdsLowPrioritySlot(job: ActiveJob): boolean {
  return jobActivity(job) === true
}

export function jobActivity(job: ActiveJob): boolean | 'suspended' {
  if (job.kind === 'look') {
    return job.startedAt !== undefined && job.endedAt === undefined
  }
  if (!job.lowPriority) {
    return false
  }
  if (job.kind === 'automation') {
    return (
      (job.status === 'dispatching' || job.status === 'dispatched') &&
      (job.waitingForPerson ? 'suspended' : true)
    )
  }
  if (job.stale || job.presence === 'gone' || job.stage === 'waiting_priority') {
    return false
  }
  if (job.state === 'start_unknown') {
    if (job.stage === 'submit_withheld') {
      return 'suspended'
    }
    if (!submitted.has(job.stage ?? '')) {
      return false
    }
  } else if (job.state !== 'starting' && job.state !== 'ready') {
    return false
  }
  // The start warning uses the rest mailbox but does not establish that a turn ended.
  if (
    job.waitingForPerson ||
    job.presence === 'prompt' ||
    (job.presence === 'resting' && job.fence !== 'start-unconfirmed')
  ) {
    return 'suspended'
  }
  return true
}
