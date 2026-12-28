import { priorityWaitReason } from '#shared/job-priority'
import { lowPriorityWork } from '../../../../../../automations/low-priority-work'
import type { OrcaRuntimeService } from '../../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../../orchestration/db/orchestration-db'
import { orchestrationReader } from '../../../../../orchestration/db/reader-worker/orchestration-reader-client'
import { waitingForPriority } from '../../../../../orchestration/db/worker-dispatch/worker-awaiting-agent-stage'
import { workerJobPriority } from '../../../bots/items/worker-origin'
import type { AcceptedWorker } from './local-worker-start'
import type { placeWorkerAgent } from './placement/worker-start-agent-placement'

export type QueuedLaunch = Pick<
  Parameters<typeof placeWorkerAgent>[0],
  | 'params'
  | 'requestedWorktree'
  | 'creationTarget'
  | 'resolvedWorktree'
  | 'mode'
  | 'parentPermission'
  | 'agent'
  | 'launch'
> & { since: number; retryLaunchWarning?: string }

async function activeLowWorkers(db: OrchestrationDb, dispatchId?: string) {
  const page = await orchestrationReader().read(db, 'workerTerminalListPage', {
    mode: 'low_priority',
    dispatchId
  })
  if (page.kind === 'error') {
    throw new Error(page.message)
  }
  return page.kind === 'ok' ? page.rows : []
}

function workerActive(db: OrchestrationDb, id: string): boolean {
  const worker = db.workerDispatches.getWorkerDispatch(id)
  if (!worker || (worker.state !== 'starting' && worker.state !== 'ready')) {
    return false
  }
  // A start lost before the normal readiness watchdog was armed cannot hold the host forever.
  return (
    (worker.state === 'ready' && Boolean(worker.agent_terminal_handle)) ||
    Date.now() - Date.parse(worker.updated_at) < 30 * 60_000
  )
}

function observeWorker(db: OrchestrationDb, id: string) {
  return async () => workerActive(db, id) && (await activeLowWorkers(db, id)).length > 0
}

export function startPriorityWorker(
  runtime: OrcaRuntimeService,
  db: OrchestrationDb,
  accepted: AcceptedWorker,
  plan: QueuedLaunch,
  launch: () => Promise<unknown>
): Promise<unknown> {
  const { started, run } = accepted
  const id = started.dispatch.id
  const queue = lowPriorityWork(runtime.requireStore())
  let result: Promise<unknown> | undefined
  const start = async () => {
    const priority = await workerJobPriority(runtime, plan.params)
    const current = db.workerDispatches.getWorkerDispatch(id)
    if (!current || !waitingForPriority(current)) {
      queue.finish(id)
      return
    }
    const options = JSON.parse(current.start_options)
    delete options.queuedLaunch
    const claimed = db.lifecycle.transitionLifecycle({
      entity: 'worker',
      id,
      from: 'starting',
      fromWorkerStage: 'waiting_priority',
      to: 'starting',
      projection: {
        runtime_epoch: runtime.getRuntimeId(),
        stage: 'accepted',
        start_options: JSON.stringify({ ...options, priority }),
        updated_at: new Date().toISOString()
      }
    })
    if (!claimed.changed) {
      queue.finish(id)
      return
    }
    if (priority !== 'low') {
      queue.finish(id)
    }
    db.workerDockSources?.changedDispatch(id)
    return launch()
  }
  queue.enqueue({
    id,
    since: plan.since,
    active: observeWorker(db, id),
    waiting: async () => {
      if (!waitingForPriority(db.workerDispatches.getWorkerDispatch(id))) {
        return 'remove'
      }
      return (await workerJobPriority(runtime, plan.params)) === 'low' ? 'keep' : 'promote'
    },
    start() {
      result = start()
      void result.then(
        () => {
          if (!workerActive(db, id)) {
            queue.finish(id)
          }
        },
        (error) => {
          const worker = db.workerDispatches.getWorkerDispatch(id)
          if (worker?.state === 'starting') {
            db.workerDispatches.failWorkerStart(id, worker.stage, String(error))
            runtime.notifyMessageArrived(plan.params.from, 'status')
          }
          queue.finish(id)
        }
      )
    }
  })
  return (
    result ??
    Promise.resolve({
      state: 'starting',
      stage: 'waiting_priority',
      waiting: true,
      dispatchId: id,
      taskId: started.task.id,
      runId: run.id,
      launch: plan.launch.receipt,
      mode: plan.mode,
      warning: priorityWaitReason(queue.mode()),
      next: 'Waiting. Do not start a second worker. Orca will start this dispatch and wake you when it reports.'
    })
  )
}

export async function recoverPriorityWorkers(runtime: OrcaRuntimeService): Promise<void> {
  const db = runtime.getExistingOrchestrationDb()
  if (!db) {
    return
  }
  const queue = lowPriorityWork(runtime.requireStore())
  const rows = await activeLowWorkers(db)
  for (const { dispatchId: id } of rows.toReversed()) {
    const worker = db.workerDispatches.getWorkerDispatch(id)
    if (!worker) {
      continue
    }
    if (!waitingForPriority(worker)) {
      if (!queue.has(id) && workerActive(db, id)) {
        queue.track({ id, since: 0, active: observeWorker(db, id), start: () => {} })
      }
      continue
    }
    const { queuedLaunch: plan }: { queuedLaunch?: QueuedLaunch } = JSON.parse(worker.start_options)
    if (!plan) {
      continue
    }
    if (queue.has(id)) {
      continue
    }
    const dispatch = db.dispatches.getDispatchContextById(id)
    const task = dispatch && db.tasks.getTask(dispatch.task_id)
    const run = dispatch && db.runs.getRun(dispatch.run_id)
    if (!dispatch || !task || !run || dispatch.status !== 'pending') {
      queue.forget(id)
      continue
    }
    const accepted = { started: { dispatch, task, worker }, run, retained: undefined, effects: [] }
    void startPriorityWorker(runtime, db, accepted, plan, async () => {
      const { launchAcceptedWorker } = await import('./local-worker-start')
      return launchAcceptedWorker(runtime, db, accepted, plan, () => {})
    })
  }
}
