import type { OrchestrationDb } from '../orchestration-db'
import { orchestrationReader } from '../reader-worker/orchestration-reader-client'

export async function activeLowWorkers(db: OrchestrationDb, purpose: 'observe' | 'restore') {
  const page = await orchestrationReader().read(db, 'workerTerminalListPage', {
    mode: 'low_priority',
    purpose,
    activeSince: new Date(Date.now() - 30 * 60_000).toISOString()
  })
  if (page.kind === 'error') {
    throw new Error(page.message)
  }
  return new Map((page.kind === 'ok' ? page.rows : []).map((row) => [row.dispatchId, row]))
}

export type PriorityWorkerSnapshot = Awaited<ReturnType<typeof activeLowWorkers>>
