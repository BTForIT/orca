import { jobActivity } from '../../../../automations/job-admission'
import type { WorkerTerminalListRow } from '../worker-terminal/worker-terminal-list-page-read'
import type { OrchestrationDb } from '../orchestration-db'
import { orchestrationReader } from '../reader-worker/orchestration-reader-client'

function activity(row: WorkerTerminalListRow): boolean | 'suspended' {
  if (row.priorityOptions && row.workerStage === 'waiting_priority') {
    return true
  }
  return jobActivity({
    waitingForPerson: row.pendingApproval || row.pendingInput,
    stale: row.priorityStale,
    kind: 'worker',
    state: row.workerState,
    stage: row.workerStage,
    lowPriority: row.lowPriority === true,
    presence: row.priorityPresence,
    fence: row.priorityFence
  })
}

export async function activeLowWorkers(db: OrchestrationDb) {
  const page = await orchestrationReader().read(db, 'workerTerminalListPage', {
    mode: 'low_priority',
    activeSince: new Date(Date.now() - 30 * 60_000).toISOString()
  })
  if (page.kind === 'error') {
    throw new Error(page.message)
  }
  return new Map(
    (page.kind === 'ok' ? page.rows : []).map((row) => [
      row.dispatchId,
      { ...row, activity: activity(row) }
    ])
  )
}

export type PriorityWorkerSnapshot = Awaited<ReturnType<typeof activeLowWorkers>>
