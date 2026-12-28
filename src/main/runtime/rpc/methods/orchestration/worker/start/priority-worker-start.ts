import { holdsLowPrioritySlot } from '../../../../../../automations/job-admission'
import { priorityWaitReason } from '#shared/job-priority'
import { lowPriorityWork } from '../../../../../../automations/low-priority-work'
import type { OrcaRuntimeService } from '../../../../../orca-runtime'
import type { OrchestrationDb } from '../../../../../orchestration/db/orchestration-db'
import {
  activeLowWorkers,
  type PriorityWorkerSnapshot
} from '../../../../../orchestration/db/worker-dispatch/priority-worker-snapshot'
import { recoverablePlacement } from '../../../../../orchestration/db/worker-dispatch/worker-awaiting-agent-stage'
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

const snapshots = new WeakMap<object, Map<OrchestrationDb, ReturnType<typeof activeLowWorkers>>>()
function snapshot(db: OrchestrationDb, pass: object) {
  const passRows =
    snapshots.get(pass) ?? new Map<OrchestrationDb, ReturnType<typeof activeLowWorkers>>()
  snapshots.set(pass, passRows)
  const rows = passRows.get(db) ?? activeLowWorkers(db, 'observe')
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
  launch: (worker: WorkerDispatchRow) => Promise<unknown>,
  claimedBeforeRestart = false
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
    const priority = claimedBeforeRestart
      ? plan.params.priority
      : await workerJobPriority(runtime, plan.params)
    const current = db.workerDispatches.getWorkerDispatch(id)
    if (
      !current ||
      !recoverablePlacement(current) ||
      (claimedBeforeRestart && db.workerTerminals.getWorkerTerminalResourceByOwner(id))
    ) {
      queue.finish(id)
      return
    }
    if (current.stage !== 'waiting_priority' && current.runtime_epoch === runtime.getRuntimeId()) {
      return
    }
    if (priority === 'low' && queue.recheck(id, { priority, claimed: claimedBeforeRestart })) {
      return receipt()
    }
    // Retain the plan through workspace creation, until custody or possible brief delivery.
    plan.params.priority = priority === 'normal' ? undefined : priority
    const claimed = db.lifecycle.transitionLifecycle({
      entity: 'worker',
      id,
      from: 'starting',
      fromWorkerStage: current.stage,
      to: 'starting',
      projection: {
        runtime_epoch: runtime.getRuntimeId(),
        stage: 'priority_admitted',
        start_options: JSON.stringify({
          ...JSON.parse(current.start_options),
          priority: plan.params.priority,
          queuedLaunch: plan
        }),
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
    return launch({ ...current, stage: 'priority_admitted' })
  }
  queue.enqueue(
    {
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
              (worker.stage !== 'waiting_priority' &&
                !holdsLowPrioritySlot({
                  kind: 'worker',
                  state: worker.state,
                  stage: worker.stage,
                  lowPriority: plan.params.priority === 'low'
                }))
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
    },
    { priority: plan.params.priority, claimed: claimedBeforeRestart }
  )
  return result ?? Promise.resolve(receipt())
}

function createdWorkspace(json: string): string | undefined {
  const resources: unknown = JSON.parse(json)
  if (!Array.isArray(resources)) {
    return undefined
  }
  for (const resource of resources) {
    if (
      resource?.kind === 'worktree' &&
      typeof resource.id === 'string' &&
      (resource.action === 'created_child' || resource.action === 'created_top_level')
    ) {
      return resource.id
    }
  }
  return undefined
}

export async function recoverPriorityWorkers(
  runtime: OrcaRuntimeService,
  snapshot?: PriorityWorkerSnapshot
): Promise<void> {
  const db = runtime.getExistingOrchestrationDb()
  if (!db) {
    return
  }
  const queue = lowPriorityWork(runtime.requireStore())
  const rows = snapshot ?? (await activeLowWorkers(db, 'restore'))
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
    void startPriorityWorker(
      runtime,
      db,
      identity,
      plan,
      async (worker) => {
        const dispatch = db.dispatches.getDispatchContextById(id)
        const task = db.tasks.getTask(row.taskId)
        const run = db.runs.getRun(row.runId)
        if (!dispatch || !task || !run || dispatch.status !== 'pending') {
          throw new Error('Worker dispatch is no longer pending.')
        }
        if (plan.creationTarget) {
          const worktreeId = worker.worktree_id ?? createdWorkspace(worker.residual_resources)
          if (worktreeId) {
            plan.resolvedWorktree = await runtime.parts.catalog.showManagedTerminalWorkspace(
              `id:${worktreeId}`
            )
            plan.creationTarget = undefined
          }
        }
        const accepted = {
          started: { dispatch, task, worker },
          run,
          retained: undefined,
          effects: []
        }
        return launchAcceptedWorker(runtime, db, accepted, plan, () => {})
      },
      row.workerStage !== 'waiting_priority'
    ).catch(() => {})
  }
}
