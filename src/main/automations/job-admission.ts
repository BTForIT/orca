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
  if (job.kind === 'look') {
    return job.startedAt !== undefined && job.endedAt === undefined
  }
  if (!job.lowPriority || job.waitingForPerson) {
    return false
  }
  if (job.kind === 'automation') {
    return job.status === 'dispatching' || job.status === 'dispatched'
  }
  // The start warning uses the rest mailbox but does not establish that a turn ended.
  if (
    job.presence &&
    job.presence !== 'working' &&
    !(job.presence === 'resting' && job.fence === 'start-unconfirmed')
  ) {
    return false
  }
  if (job.state === 'start_unknown') {
    return submitted.has(job.stage ?? '') && !job.stale
  }
  if (job.state === 'starting') {
    return job.stage !== 'waiting_priority' && !job.stale
  }
  return job.state === 'ready' && !job.stale
}
