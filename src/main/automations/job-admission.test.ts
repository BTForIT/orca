import { AutomationService } from './automation-service'
import { orchestrationReader } from '../runtime/orchestration/db/reader-worker/orchestration-reader-client'
import { reportWorkerStopsAcrossRestart } from '../runtime/orchestration/workers/turn-stops/restart-worker-stop-report'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeTestStores, testState } from '../persistence/persistence-test-harness'
import {
  createWorkerReleaseFixture,
  isStartReceipt
} from '../runtime/rpc/methods/orchestration/worker/release/worker-release.test-fixture'
import { recoverPriorityWorkers } from '../runtime/rpc/methods/orchestration/worker/start/priority-worker-start'
import { settleRestartCutWorkerStart } from '../runtime/orchestration/db/worker-dispatch/restart-cut-worker-start'
import { storeWith } from './automation-launch.test-fixture'
import { itemJobPriority, type LowPriorityMode } from '#shared/job-priority'
import { LowPriorityWork, lowPriorityWork } from './low-priority-work'
import { holdsLowPrioritySlot, mayStartNow } from './job-admission'

it('normalizes item priority from hosts with and without the field', () => {
  expect(
    [null, {}, { priority: 'urgent' }, { priority: 'high' }, { priority: 'low' }].map(
      itemJobPriority
    )
  ).toEqual(['normal', 'normal', 'high', 'high', 'low'])
})

it('preserves arrival order across kinds, skips held looks and releases a lost or waiting job', async () => {
  let mode: LowPriorityMode = 'run'
  const queue = new LowPriorityWork(() => mode)
  queue.start()
  const started: string[] = []
  const ended = new Set<string>()
  const submit = (id: string, since: number) =>
    queue.enqueue({
      id,
      since,
      active: () => !ended.has(id),
      start: () => started.push(id),
      skipOnHold: id === 'look' ? () => ended.add(id) : undefined
    })
  submit('first', 1)
  submit('second', 2)
  mode = 'hold'
  submit('worker', 4)
  submit('automation', 3)
  submit('look', 5)
  expect(ended.has('look')).toBe(true)
  expect(queue.waiting).toBe(2)
  mode = 'slow'
  queue.finish('first')
  expect(started).toEqual(['first', 'second'])
  ended.add('second')
  await queue.tick()
  expect(started).toEqual(['first', 'second', 'automation'])
  submit('look', 6)
  queue.finish('automation')
  expect(started.at(-1)).toBe('worker')
  mode = 'run'
  queue.drain()
  expect(started).toEqual(['first', 'second', 'automation', 'worker', 'look'])
})

it.each(['run', 'hold', 'slow'] as const)(
  'uses the stored lifecycle to count work and decide admission in %s',
  (mode) => {
    for (const status of [
      'pending',
      'dispatching',
      'dispatched',
      'completed',
      'skipped_missed',
      'skipped_unavailable',
      'skipped_needs_interactive_auth',
      'skipped_precheck',
      'dispatch_failed'
    ]) {
      const active = status === 'dispatching' || status === 'dispatched'
      expect(holdsLowPrioritySlot({ kind: 'automation', status, lowPriority: true })).toBe(active)
      expect(holdsLowPrioritySlot({ kind: 'automation', status, lowPriority: false })).toBe(false)
      expect(
        holdsLowPrioritySlot({
          kind: 'automation',
          status,
          lowPriority: true,
          waitingForPerson: true
        })
      ).toBe(false)
    }
    for (const stage of [
      'waiting_priority',
      'priority_admitted',
      'priority_placing',
      'worktree_creating',
      'worktree_created',
      'terminal_creating',
      'terminal_readying',
      'setup_settled',
      'authority_attached',
      'awaiting_agent',
      'dispatch_input',
      'turn_observation'
    ]) {
      const worker = { kind: 'worker', state: 'starting', stage, lowPriority: true } as const
      expect(holdsLowPrioritySlot(worker)).toBe(stage !== 'waiting_priority')
      expect(holdsLowPrioritySlot({ ...worker, waitingForPerson: true })).toBe(false)
      expect(holdsLowPrioritySlot({ ...worker, lowPriority: false })).toBe(false)
    }
    for (const state of [
      'ready',
      'succeeded',
      'failed',
      'stopping',
      'stop_unknown',
      'stopped',
      'abandoned'
    ]) {
      const worker = { kind: 'worker', state, stage: 'input_accepted', lowPriority: true } as const
      expect(holdsLowPrioritySlot(worker)).toBe(state === 'ready')
      for (const presence of ['gone', 'resting', 'prompt']) {
        expect(holdsLowPrioritySlot({ ...worker, presence })).toBe(false)
      }
    }
    expect(holdsLowPrioritySlot({ kind: 'look', startedAt: 1 })).toBe(true)
    expect(holdsLowPrioritySlot({ kind: 'look', startedAt: 1, endedAt: 2 })).toBe(false)
    expect(holdsLowPrioritySlot({ kind: 'look' })).toBe(false)
    for (const priority of ['low', 'normal', 'high'] as const) {
      const pending = { priority, claimed: false }
      expect(mayStartNow(pending, mode, false)).toBe(priority !== 'low' || mode !== 'hold')
      expect(mayStartNow(pending, mode, true)).toBe(priority !== 'low' || mode === 'run')
      expect(mayStartNow({ ...pending, ownerRun: true }, mode, true)).toBe(true)
      expect(mayStartNow({ ...pending, claimed: true }, mode, true)).toBe(true)
    }
  }
)

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: { isEncryptionAvailable: () => false }
}))

beforeEach(() => {
  testState.dir = mkdtempSync(join(tmpdir(), 'orca-priority-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-30T09:59:00Z'))
})

afterEach(async () => {
  await closeTestStores()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(testState.dir, { recursive: true, force: true })
})

async function workerHost() {
  const { store } = await storeWith()
  store.updateSettings({ lowPriorityWork: 'hold' })
  const fixture = createWorkerReleaseFixture(store)
  const { db, call, activeRunId } = fixture
  const queue = lowPriorityWork(store)
  const submit = async (options: Record<string, unknown> = {}) => {
    const task = db.tasks.createTask({ spec: 'Read changes', runId: activeRunId })
    const result = await call('orchestration.workerStart', {
      task: task.id,
      agent: 'codex',
      from: 'term_coord',
      priority: 'low',
      ...options
    })
    if (!isStartReceipt(result)) {
      throw new Error('missing receipt')
    }
    return result.dispatchId
  }
  const reconnect = () =>
    reportWorkerStopsAcrossRestart({
      db,
      chats: null,
      reportDeps: { getDb: () => db, isWaitingForMail: () => false, notify: () => {} },
      reportRestingPane: async () => {},
      reportUnconfirmedStart: (id) =>
        fixture.runtime.parts.workers.reportUnconfirmedWorkerStart(id),
      priorityQueue: queue
    })
  return { ...fixture, store, queue, submit, reconnect }
}

it('inherits the item on retry and rechecks a transient promotion before claiming', async () => {
  const { runtime, db, queue, startSettledWorker, call } = await workerHost()
  try {
    const { taskId, dispatchId } = await startSettledWorker('failed')
    db.db
      .prepare("UPDATE dispatch_contexts SET origin_ref='bot-item:review' WHERE id=?")
      .run(dispatchId)
    const get = vi.fn(async () => ({ priority: 'low' }))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this item host supplies only the optional field read for admission.
    vi.spyOn(runtime.botItems, 'store').mockReturnValue({ get } as never)
    const result = await call('orchestration.workerStart', {
      task: taskId,
      retryOf: dispatchId,
      agent: 'codex',
      from: 'term_coord'
    })
    if (!isStartReceipt(result)) {
      throw new Error('missing retry receipt')
    }
    expect(result).toMatchObject({ stage: 'waiting_priority' })
    get.mockRejectedValueOnce(new Error('read interrupted'))
    await queue.tick()
    await vi.waitFor(() => expect(queue.waiting).toBe(1))
    get.mockResolvedValue({ priority: 'high' })
    await queue.tick()
    await vi.waitFor(() =>
      expect(db.workerDispatches.getWorkerDispatch(result.dispatchId)?.state).toBe('ready')
    )
  } finally {
    db.close()
  }
})

it('keeps an attaching agent in Slow across restart until its brief settles', async () => {
  const { runtime, db, queue, submit, store } = await workerHost()
  try {
    const id = await submit()
    db.workerDispatches.markWorkerStartUnknown(id, 'agent_starting', 'Attaching')
    queue.forget(id)
    store.updateSettings({ lowPriorityWork: 'slow' })
    await recoverPriorityWorkers(runtime)
    queue.start()
    await queue.tick()
    const next = await submit()
    expect(db.workerDispatches.getWorkerDispatch(next)?.stage).toBe('waiting_priority')
  } finally {
    db.close()
  }
})

it.each(['priority_admitted', 'priority_placing'])(
  'recovers %s before placement exactly once',
  async (stage) => {
    const { runtime, db, queue, submit, store } = await workerHost()
    try {
      const id = await submit()
      db.db
        .prepare("UPDATE worker_dispatches SET stage=?,runtime_epoch='old' WHERE dispatch_id=?")
        .run(stage, id)
      queue.forget(id)
      store.updateSettings({ lowPriorityWork: 'run' })
      expect(settleRestartCutWorkerStart(db, id, 'next')?.state).toBe('starting')
      await recoverPriorityWorkers(runtime)
      await recoverPriorityWorkers(runtime)
      await vi.waitFor(() => expect(db.workerDispatches.getWorkerDispatch(id)?.state).toBe('ready'))
      expect(db.workerTerminals.getWorkerTerminalResourceByOwner(id)).toBeDefined()
    } finally {
      db.close()
    }
  }
)

it('commits cancellation of an unplaced worker before the stop transaction returns', async () => {
  const { runtime, db, submit } = await workerHost()
  try {
    const id = await submit()
    db.workerStops.beginWorkerStop(id, runtime.getRuntimeId())
    expect(db.workerDispatches.getWorkerDispatch(id)?.state).toBe('stopped')
    expect(db.dispatches.getDispatchContextById(id)?.status).toBe('failed')
  } finally {
    db.close()
  }
})

it('retains a held worker after its requesting CLI has exited', async () => {
  const { db, submit, store, queue } = await workerHost()
  try {
    const id = await submit({ keepOpen: true })
    store.updateSettings({ lowPriorityWork: 'run' })
    queue.drain()
    await vi.waitFor(() => expect(db.workerDispatches.getWorkerDispatch(id)?.state).toBe('ready'))
    expect(db.workerTerminals.getWorkerTerminalResourceByOwner(id)?.release_state).toBe('retained')
  } finally {
    db.close()
  }
})

it('preserves the original queue position if a transient fallback reads low at the final claim', async () => {
  const { runtime, db, queue, submit } = await workerHost()
  try {
    const id = await submit()
    const options = JSON.parse(db.workerDispatches.getWorkerDispatch(id)!.start_options)
    options.queuedLaunch.params.origin = 'bot-item:review'
    db.db
      .prepare('UPDATE worker_dispatches SET start_options=? WHERE dispatch_id=?')
      .run(JSON.stringify(options), id)
    queue.forget(id)
    const get = vi
      .fn(async () => ({ priority: 'low' }))
      .mockRejectedValueOnce(new Error('temporarily offline'))
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: this item host only reads the priority field.
    vi.spyOn(runtime.botItems, 'store').mockReturnValue({ get } as never)
    await recoverPriorityWorkers(runtime)
    await queue.tick()
    await vi.waitFor(() => expect(queue.waiting).toBe(1))
    expect(db.workerDispatches.getWorkerDispatch(id)?.stage).toBe('waiting_priority')
  } finally {
    db.close()
  }
})

it.each([
  ['agent_starting', 'start-unconfirmed', true],
  ['dispatch_input', 'start-unconfirmed', true],
  ['turn_observation', 'start-unconfirmed', true],
  ['turn_start_unobserved', 'start-unconfirmed', true],
  ['turn_start_unobserved', 'idle', false],
  ['submit_withheld', 'start-unconfirmed', false]
] as const)('reconciles a %s worker with %s evidence in Slow', async (stage, fence, occupies) => {
  const { runtime, db, queue, submit, store } = await workerHost()
  try {
    const id = await submit()
    db.workerDispatches.markWorkerStartUnknown(id, stage, 'Waiting')
    db.db
      .prepare(
        "INSERT INTO worker_presence(dispatch_id, presence, generation, fence) VALUES (?, 'resting', 1, ?)"
      )
      .run(id, fence)
    queue.forget(id)
    store.updateSettings({ lowPriorityWork: 'slow' })
    await recoverPriorityWorkers(runtime)
    queue.start()
    await queue.tick()
    expect(queue.has(id)).toBe(true)
    const next = await submit()
    if (occupies) {
      expect(db.workerDispatches.getWorkerDispatch(next)?.stage).toBe('waiting_priority')
      db.db
        .prepare("UPDATE worker_presence SET presence='gone', fence='gone' WHERE dispatch_id=?")
        .run(id)
      await queue.tick()
    }
    await vi.waitFor(() => expect(db.workerDispatches.getWorkerDispatch(next)?.state).toBe('ready'))
  } finally {
    db.close()
  }
})

it.each([
  ['worktree_creating', false],
  ['worktree_creating', true],
  ['worktree_created', true],
  ['terminal_creating', true]
] as const)(
  'reports a restart at %s with recorded workspace %s without bypassing setup',
  async (stage, known) => {
    const { runtime, db, queue, submit, store } = await workerHost()
    try {
      const id = await submit()
      const worker = () => db.workerDispatches.getWorkerDispatch(id)!
      const options = JSON.parse(worker().start_options)
      options.queuedLaunch.creationTarget = { repoSelector: 'repo' }
      options.queuedLaunch.requestedWorktree = 'new-child'
      delete options.queuedLaunch.resolvedWorktree
      db.db
        .prepare(
          "UPDATE worker_dispatches SET stage=?,runtime_epoch='old',start_options=?,worktree_id=?,residual_resources=?,setup_state='running' WHERE dispatch_id=?"
        )
        .run(
          stage,
          JSON.stringify(options),
          stage === 'worktree_created' ? 'repo::worktree' : null,
          JSON.stringify(
            known ? [{ kind: 'worktree', action: 'created_child', id: 'repo::worktree' }] : []
          ),
          id
        )
      queue.forget(id)
      store.updateSettings({ lowPriorityWork: 'run' })
      await recoverPriorityWorkers(runtime)
      await runtime.parts.workers.reportUnconfirmedWorkerStart(id)
      await runtime.parts.workers.reportUnconfirmedWorkerStart(id)
      expect(worker()).toMatchObject({ state: 'failed', stage, agent_terminal_handle: null })
      const mail = db.db.prepare('SELECT body FROM messages').all()
      expect(mail).toHaveLength(1)
      if (known) {
        expect(mail[0].body).toContain('workspace worktree')
      }
      expect(runtime.parts.input.sendTerminalAgentPrompt).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  }
)

it('leaves an ordinary workspace named queuedLaunch on stock restart recovery', async () => {
  const { runtime, db, submit, queue } = await workerHost()
  try {
    const id = await submit()
    queue.forget(id)
    db.db
      .prepare(
        "UPDATE worker_dispatches SET stage='worktree_creating',runtime_epoch='old',start_options=? WHERE dispatch_id=?"
      )
      .run(JSON.stringify({ name: 'queuedLaunch' }), id)
    await runtime.parts.workers.reportUnconfirmedWorkerStart(id)
    expect(db.workerDispatches.getWorkerDispatch(id)?.state).toBe('failed')
    expect(db.db.prepare('SELECT body FROM messages').all()).toHaveLength(1)
  } finally {
    db.close()
  }
})

it('does not replay a placement already claimed by this runtime', async () => {
  const { runtime, db, queue, submit, store } = await workerHost()
  try {
    const id = await submit()
    db.db
      .prepare(
        "UPDATE worker_dispatches SET stage='priority_placing',runtime_epoch=?,updated_at=? WHERE dispatch_id=?"
      )
      .run(runtime.getRuntimeId(), new Date().toISOString(), id)
    queue.forget(id)
    store.updateSettings({ lowPriorityWork: 'run' })
    await recoverPriorityWorkers(runtime)
    await queue.tick()
    expect(queue.has(id)).toBe(true)
    expect(db.workerDispatches.getWorkerDispatch(id)?.stage).toBe('priority_placing')
    vi.setSystemTime(new Date(Date.now() + 31 * 60_000))
    await queue.tick()
    expect(queue.has(id)).toBe(false)
    expect(db.workerTerminals.getWorkerTerminalResourceByOwner(id)).toBeUndefined()
  } finally {
    db.close()
  }
})

it('omits implicit normal for a linked item on a host without item priority', async () => {
  const { runtime, db, startSettledWorker, call, store } = await workerHost()
  try {
    store.updateSettings({ lowPriorityWork: 'run' })
    const { taskId, dispatchId } = await startSettledWorker('failed')
    db.db
      .prepare("UPDATE dispatch_contexts SET origin_ref='bot-item:legacy' WHERE id=?")
      .run(dispatchId)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: an older host returns no item priority.
    vi.spyOn(runtime.botItems, 'store').mockReturnValue({ get: async () => ({}) } as never)
    const result = await call('orchestration.workerStart', {
      task: taskId,
      retryOf: dispatchId,
      agent: 'codex',
      from: 'term_coord'
    })
    if (!isStartReceipt(result)) {
      throw new Error('Missing receipt')
    }
    expect(
      JSON.parse(db.workerDispatches.getWorkerDispatch(result.dispatchId)!.start_options)
    ).not.toHaveProperty('priority')
  } finally {
    db.close()
  }
})

it('persists the personal workspace keep-open default before the waiting receipt', async () => {
  const { runtime, db, submit } = await workerHost()
  try {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: preflight only needs the repository identity and kind.
    vi.spyOn(runtime, 'showRepo').mockResolvedValue({ id: 'repo', kind: 'git' } as never)
    const id = await submit({ worktree: 'new-top-level', repo: 'repo' })
    const options = JSON.parse(db.workerDispatches.getWorkerDispatch(id)!.start_options)
    expect(options.queuedLaunch.params.keepOpen).toBe(true)
  } finally {
    db.close()
  }
})

it.each(['worktree_created', 'dispatch_input', 'turn_observation'])(
  'never replays %s after a terminal took custody',
  async (stage) => {
    const { runtime, db, queue, submit, store } = await workerHost()
    try {
      const id = await submit()
      db.db
        .prepare(
          "UPDATE worker_dispatches SET runtime_epoch='old',stage=?,agent_terminal_handle='term_worker' WHERE dispatch_id=?"
        )
        .run(stage, id)
      queue.forget(id)
      store.updateSettings({ lowPriorityWork: 'run' })
      const cut = settleRestartCutWorkerStart(db, id, 'new')
      expect(cut?.state).toBe('start_unknown')
      await recoverPriorityWorkers(runtime)
      await queue.tick()
      expect(db.workerDispatches.getWorkerDispatch(id)).toEqual(cut)
      expect(db.workerTerminals.getWorkerTerminalResourceByOwner(id)).toBeUndefined()
    } finally {
      db.close()
    }
  }
)

it.each(['answer first', 'admit during wait', 'restart waiting'] as const)(
  'keeps watching a worker in Slow through a question and %s',
  async (order) => {
    const { runtime, db, queue, submit, store } = await workerHost()
    try {
      store.updateSettings({ lowPriorityWork: 'slow' })
      queue.start()
      const first = await submit()
      const taskId = db.dispatches.getDispatchContextById(first)!.task_id
      const run = db.runs.getRun(db.dispatches.getDispatchContextById(first)!.run_id)!
      const { question } = db.questions.createQuestion({
        runId: run.id,
        dispatchId: first,
        askerHandle: 'term_worker',
        question: 'Continue?'
      })
      if (order === 'restart waiting') {
        queue.forget(first)
        await recoverPriorityWorkers(runtime)
      }
      await queue.tick()
      let during = false
      if (order === 'admit during wait') {
        queue.enqueue({
          id: 'look',
          since: Date.now(),
          start: () => {
            during = true
          },
          active: () => during
        })
        await vi.waitFor(() => expect(during).toBe(true))
      }
      db.questions.answerQuestion({
        runId: run.id,
        messageId: question.message_id,
        body: 'Yes',
        consumerGeneration: run.consumer_generation
      })
      if (during) {
        queue.finish('look')
      }
      const next = await submit()
      await queue.tick()
      expect(db.workerDispatches.getWorkerDispatch(next)?.stage).toBe('waiting_priority')
      db.workerReports.settleWorkerReport({
        taskId,
        dispatchId: first,
        outcome: 'succeeded',
        result: 'Finished'
      })
      await queue.tick()
      await vi.waitFor(() =>
        expect(db.workerDispatches.getWorkerDispatch(next)?.state).toBe('ready')
      )
    } finally {
      db.close()
    }
  }
)

const terminalLauncher = {
  available: () => true,
  launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'scheduled' })
}

it.each(['timeout', 'queue full'])(
  'reports an ordinary restart in Run despite a reader %s',
  async (failure) => {
    const { runtime, db, queue, submit, store, reconnect } = await workerHost()
    const service = new AutomationService(store, {
      terminalLauncher,
      tickMs: 50,
      recoverWorkers: () => recoverPriorityWorkers(runtime)
    })
    try {
      const interrupted = await submit()
      const held = await submit()
      queue.forget(interrupted)
      queue.forget(held)
      queue.stop()
      db.db
        .prepare(
          "UPDATE worker_dispatches SET stage='worktree_creating',runtime_epoch='old',start_options='{}' WHERE dispatch_id=?"
        )
        .run(interrupted)
      store.updateSettings({ lowPriorityWork: 'run' })
      service.start()
      vi.spyOn(orchestrationReader(), 'read').mockRejectedValueOnce(new Error(failure))
      await reconnect()
      const mail = () => db.db.prepare('SELECT body FROM messages').all()
      expect(mail()).toHaveLength(1)
      expect(db.workerDispatches.getWorkerDispatch(interrupted)?.state).toBe('failed')
      await vi.waitFor(() =>
        expect(db.workerDispatches.getWorkerDispatch(held)?.state).toBe('ready')
      )
      expect(mail()).toHaveLength(1)
    } finally {
      service.stop()
      db.close()
    }
  }
)

it('keeps a queued schedule behind a surviving worker through a failed first Slow read', async () => {
  const { runtime, db, queue, submit, store } = await workerHost()
  const automation = store.listAutomations()[0]
  store.updateAutomation(automation.id, { priority: 'low', missedRunGraceMinutes: 60 })
  const before = new AutomationService(store, { terminalLauncher })
  const retry = Promise.withResolvers<void>()
  const read = vi
    .fn(async () => {
      await retry.promise
      await recoverPriorityWorkers(runtime)
    })
    .mockRejectedValueOnce(new Error('reader unavailable'))
  const after = new AutomationService(store, { terminalLauncher, tickMs: 50, recoverWorkers: read })
  try {
    store.updateSettings({ lowPriorityWork: 'run' })
    const first = await submit()
    const taskId = db.dispatches.getDispatchContextById(first)!.task_id
    store.updateSettings({ lowPriorityWork: 'slow' })
    vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
    before.start()
    await vi.waitFor(() => expect(queue.waiting).toBe(1))
    before.stop()
    queue.forget(first)
    after.start()
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1))
    const scheduled = () => store.listAutomationRuns(automation.id)[0]
    expect(scheduled()).toMatchObject({ status: 'pending', priorityWait: 'slow' })
    retry.resolve()
    await vi.waitFor(() => expect(queue.has(first)).toBe(true))
    expect(scheduled()?.status).toBe('pending')
    db.workerReports.settleWorkerReport({
      taskId,
      dispatchId: first,
      outcome: 'succeeded',
      result: 'Done'
    })
    await vi.waitFor(() => expect(scheduled()?.status).toBe('dispatched'))
    expect(store.listAutomationRuns(automation.id)).toHaveLength(1)
  } finally {
    retry.resolve()
    before.stop()
    after.stop()
    db.close()
  }
})

it.each(['before', 'after'])(
  'checks survivors when switching to Slow %s reconnect finishes',
  async (order) => {
    const { runtime, db, queue, submit, store, reconnect } = await workerHost()
    const barrier = Promise.withResolvers<void>()
    const read = vi.fn(async () => {
      await barrier.promise
      await recoverPriorityWorkers(runtime)
    })
    const service = new AutomationService(store, { terminalLauncher, recoverWorkers: read })
    try {
      store.updateSettings({ lowPriorityWork: 'run' })
      const first = await submit()
      queue.forget(first)
      service.start()
      await service.runInAutomationLane(store.listAutomations()[0].id, async () => {})
      if (order === 'after') {
        await reconnect()
      }
      expect(queue.has(first)).toBe(false)
      expect(read.mock.calls).toHaveLength(0)
      store.updateSettings({ lowPriorityWork: 'slow' })
      queue.drain()
      if (order === 'before') {
        await reconnect()
      }
      const second = await submit()
      expect(db.workerDispatches.getWorkerDispatch(second)?.stage).toBe('waiting_priority')
      barrier.resolve()
      await vi.waitFor(() => expect(queue.has(first)).toBe(true))
      await queue.tick()
      expect(db.workerDispatches.getWorkerDispatch(second)?.stage).toBe('waiting_priority')
    } finally {
      barrier.resolve()
      service.stop()
      db.close()
    }
  }
)

it('keeps answers, ordinary work and owner runs moving while Slow reads keep failing', async () => {
  const { db, queue, submit, store } = await workerHost()
  const read = vi.fn(async () => {
    throw new Error('reader busy')
  })
  const service = new AutomationService(store, {
    terminalLauncher,
    tickMs: 50,
    recoverWorkers: read
  })
  try {
    store.updateSettings({ lowPriorityWork: 'slow' })
    service.start()
    await vi.waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1))
    const normal = await submit({ priority: 'normal' })
    const low = await submit()
    const run = db.runs.getRun(db.dispatches.getDispatchContextById(normal)!.run_id)!
    const { question } = db.questions.createQuestion({
      runId: run.id,
      dispatchId: normal,
      askerHandle: 'term_worker',
      question: 'Continue?'
    })
    db.questions.answerQuestion({
      runId: run.id,
      messageId: question.message_id,
      body: 'Yes',
      consumerGeneration: run.consumer_generation
    })
    const automation = store.listAutomations()[0]
    store.updateAutomation(automation.id, { priority: 'low' })
    await service.runNow(automation.id)
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatched')
    )
    expect(db.workerDispatches.getWorkerDispatch(normal)?.state).toBe('ready')
    expect(db.workerDispatches.getWorkerDispatch(low)?.stage).toBe('waiting_priority')
    db.workerReports.settleWorkerReport({
      taskId: db.dispatches.getDispatchContextById(normal)!.task_id,
      dispatchId: normal,
      outcome: 'succeeded',
      result: 'Done'
    })
    store.updateSettings({ lowPriorityWork: 'run' })
    queue.drain()
    await vi.waitFor(() => expect(db.workerDispatches.getWorkerDispatch(low)?.state).toBe('ready'))
  } finally {
    service.stop()
    db.close()
  }
})
