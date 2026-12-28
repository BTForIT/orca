import { priorityWaitReason } from '#shared/job-priority'
import { lowPriorityWork } from '../../../../../../automations/low-priority-work'
import type { OrcaRuntimeService } from '../../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../../orchestration/db/orchestration-db'
import { orchestrationReader } from '../../../../../orchestration/db/reader-worker/orchestration-reader-client'
import {
  waitingForPriority,
  WORKER_AGENT_STARTING_STAGE
} from '../../../../../orchestration/db/worker-dispatch/worker-awaiting-agent-stage'
import { workerJobPriority } from '../../../bots/items/worker-origin'
import type { WorkerDispatchRow } from '../../../../../orchestration/db/orchestration-records'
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

async function activeLowWorkers(db: OrchestrationDb) {
  const page = await orchestrationReader().read(db, 'workerTerminalListPage', {
    mode: 'low_priority',
    activeSince: new Date(Date.now() - 30 * 60_000).toISOString()
  })
  if (page.kind === 'error') {
    throw new Error(page.message)
  }
  return new Map((page.kind === 'ok' ? page.rows : []).map((row) => [row.dispatchId, row]))
}

const snapshots = new WeakMap<object, Map<OrchestrationDb, ReturnType<typeof activeLowWorkers>>>()
function snapshot(db: OrchestrationDb, pass: object) {
  const passRows =
    snapshots.get(pass) ?? new Map<OrchestrationDb, ReturnType<typeof activeLowWorkers>>()
  snapshots.set(pass, passRows)
  const rows = passRows.get(db) ?? activeLowWorkers(db)
  passRows.set(db, rows)
  return rows
}

function observeWorker(db: OrchestrationDb, id: string) {
  return async (pass: object) => (await snapshot(db, pass)).has(id)
}

type WorkerIdentity = { dispatchId: string; taskId: string; runId: string }

export function startPriorityWorker(
  runtime: OrcaRuntimeService,
  db: OrchestrationDb,
  identity: WorkerIdentity,
  plan: QueuedLaunch,
  launch: (worker: WorkerDispatchRow) => Promise<unknown>
): Promise<unknown> {
  const id = identity.dispatchId
  const queue = lowPriorityWork(runtime.requireStore())
  let result: Promise<unknown> | undefined
  const receipt = () => ({
    state: 'starting',
    stage: 'waiting_priority',
    waiting: true,
    ...identity,
    launch: plan.launch.receipt,
    mode: plan.mode,
    warning: priorityWaitReason(queue.mode()),
    next: 'Waiting. Do not start a second worker. Orca will start this dispatch and wake you when it reports.'
  })
  const start = async () => {
    const priority = await workerJobPriority(runtime, plan.params)
    const current = db.workerDispatches.getWorkerDispatch(id)
    if (!current || !waitingForPriority(current)) {
      queue.finish(id)
      return
    }
    if (priority === 'low' && queue.recheck(id)) {
      return receipt()
    }
    // The plan stays durable until the executing runtime is ready for placement.
    const claimed = db.lifecycle.transitionLifecycle({
      entity: 'worker',
      id,
      from: 'starting',
      fromWorkerStage: current.stage,
      to: 'starting',
      projection: {
        runtime_epoch: runtime.getRuntimeId(),
        stage: 'priority_admitted',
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
    plan.params.priority = priority
    return launch(current)
  }
  queue.enqueue({
    id,
    since: plan.since,
    active: observeWorker(db, id),
    waiting: async (pass) => {
      if (!(await snapshot(db, pass)).get(id)?.priorityOptions) {
        return 'remove'
      }
      if (!plan.params.origin) {
        return 'keep'
      }
      return (await workerJobPriority(runtime, plan.params)) === 'low' ? 'keep' : 'promote'
    },
    start() {
      result = start()
      void result.then(
        () => {
          const worker = db.workerDispatches.getWorkerDispatch(id)
          if (
            !worker ||
            (worker.state !== 'starting' &&
              worker.state !== 'ready' &&
              !(worker.state === 'start_unknown' && worker.stage === WORKER_AGENT_STARTING_STAGE))
          ) {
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
  return result ?? Promise.resolve(receipt())
}

export async function recoverPriorityWorkers(runtime: OrcaRuntimeService): Promise<void> {
  const db = runtime.getExistingOrchestrationDb()
  if (!db) {
    return
  }
  const queue = lowPriorityWork(runtime.requireStore())
  const rows = await activeLowWorkers(db)
  const { launchAcceptedWorker } = await import('./local-worker-start')
  for (const [id, row] of [...rows].toReversed()) {
    if (queue.has(id)) {
      continue
    }
    if (!row.priorityOptions) {
      queue.track({ id, since: 0, active: observeWorker(db, id), start: () => {} })
      continue
    }
    const { queuedLaunch: plan }: { queuedLaunch?: QueuedLaunch } = JSON.parse(row.priorityOptions)
    if (!plan || row.dispatchStatus !== 'pending') {
      continue
    }
    const identity = { dispatchId: id, taskId: row.taskId, runId: row.runId }
    void startPriorityWorker(runtime, db, identity, plan, async (worker) => {
      const dispatch = db.dispatches.getDispatchContextById(id)
      const task = db.tasks.getTask(row.taskId)
      const run = db.runs.getRun(row.runId)
      if (!dispatch || !task || !run || dispatch.status !== 'pending') {
        throw new Error('Worker dispatch is no longer pending.')
      }
      const accepted = {
        started: { dispatch, task, worker },
        run,
        retained: undefined,
        effects: []
      }
      return launchAcceptedWorker(runtime, db, accepted, plan, () => {})
    }).catch(() => {})
  }
}
