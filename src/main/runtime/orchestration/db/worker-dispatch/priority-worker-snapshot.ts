import { recoverablePlacement } from './worker-awaiting-agent-stage'
import { jobActivity } from '../../../../automations/job-admission'
import type { WorkerTerminalListRow } from '../worker-terminal/worker-terminal-list-page-read'
import type { OrchestrationDb } from '../orchestration-db'
import { orchestrationReader } from '../reader-worker/orchestration-reader-client'

function snapshot(row: WorkerTerminalListRow) {
  const priorityOptions =
    row.priorityOptions &&
    recoverablePlacement({
      state: 'starting',
      stage: row.workerStage ?? '',
      agent_terminal_handle: null,
      start_options: row.priorityOptions
    })
      ? row.priorityOptions
      : undefined
  if (priorityOptions && row.workerStage === 'waiting_priority') {
    return { ...row, priorityOptions, activity: true as const }
  }
  const activity = jobActivity({
    waitingForPerson: row.pendingApproval || row.pendingInput,
    stale: row.priorityStale,
    kind: 'worker',
    state: row.workerState,
    stage: row.workerStage,
    lowPriority: row.lowPriority === true,
    presence: row.priorityPresence,
    fence: row.priorityFence
  })
  return { ...row, priorityOptions, activity }
}

export async function activeLowWorkers(db: OrchestrationDb) {
  const page = await orchestrationReader().read(db, 'workerTerminalListPage', {
    mode: 'low_priority',
    activeSince: new Date(Date.now() - 30 * 60_000).toISOString()
  })
  if (page.kind === 'error') {
    throw new Error(page.message)
  }
  const rows = page.kind === 'ok' ? page.rows : []
  return new Map(rows.map((row) => [row.dispatchId, snapshot(row)]))
}
