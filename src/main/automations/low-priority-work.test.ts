import { BotLookAroundRunner } from '../bots/look-around/bot-look-around-runner'
import { BotLookAroundStore } from '../bots/look-around/bot-look-around-store'
import { upNextState } from '../bots/look-around/bot-look-around-up-next'
import { AUTOMATION_METHODS } from '../runtime/rpc/methods/automations/automations'
import { eraseRpcMethods, isStreamingMethod } from '../runtime/rpc/core'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EVENT_ONLY_SCHEDULE } from '#shared/automation-event-triggers'
import { itemJobPriority, type LowPriorityMode } from '#shared/job-priority'
import { closeTestStores, testState } from '../persistence/persistence-test-harness'
import {
  createWorkerReleaseFixture,
  isStartReceipt
} from '../runtime/rpc/methods/orchestration/worker/release/worker-release.test-fixture'
import { recoverPriorityWorkers } from '../runtime/rpc/methods/orchestration/worker/start/priority-worker-start'
import { settleRestartCutWorkerStart } from '../runtime/orchestration/db/worker-dispatch/restart-cut-worker-start'
import { bot, storeWith } from './automation-launch.test-fixture'
import { AutomationService } from './automation-service'
import { LowPriorityWork, lowPriorityWork } from './low-priority-work'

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

it.each(['run', 'slow', 'hold'] as const)(
  'shares %s admission between a worker and a scheduled run',
  async (mode) => {
    const { store, automation } = await storeWith({ priority: 'low', missedRunGraceMinutes: 60 })
    store.updateSettings({ lowPriorityWork: mode })
    const { runtime, db, call, activeRunId } = createWorkerReleaseFixture(store)
    const queue = lowPriorityWork(store)
    const service = new AutomationService(store, {
      terminalLauncher: {
        available: () => true,
        launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'scheduled' })
      }
    })
    try {
      const task = db.tasks.createTask({ spec: 'Inspect changes', runId: activeRunId })
      const receipt = await call('orchestration.workerStart', {
        task: task.id,
        from: 'term_coord',
        agent: 'codex',
        priority: 'low'
      })
      if (!isStartReceipt(receipt)) {
        throw new Error('Missing dispatch')
      }
      const id = receipt.dispatchId
      const worker = () => db.workerDispatches.getWorkerDispatch(id)
      expect(receipt.state).toBe(mode === 'hold' ? 'starting' : 'ready')
      vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
      service.start()
      const scheduled = () => store.listAutomationRuns(automation.id)[0]
      await vi.waitFor(() =>
        expect(scheduled()?.status).toBe(mode === 'run' ? 'dispatched' : 'pending')
      )
      if (mode === 'hold') {
        expect(settleRestartCutWorkerStart(db, id, 'next')?.stage).toBe('waiting_priority')
        queue.forget(id)
        await recoverPriorityWorkers(runtime)
        expect(worker()?.agent_terminal_handle).toBeNull()
        expect(queue.waiting).toBe(2)
        store.updateSettings({ lowPriorityWork: 'run' })
        queue.drain()
        await vi.waitFor(() => expect(worker()?.state).toBe('ready'))
        expect(db.dispatches.getDispatchContext(task.id)?.id).toBe(id)
      } else if (mode === 'slow') {
        db.workerReports.settleWorkerReport({
          taskId: task.id,
          dispatchId: id,
          outcome: 'succeeded',
          result: 'Finished'
        })
        await queue.tick()
      }
      await vi.waitFor(() => expect(scheduled()?.status).toBe('dispatched'))
      expect(store.listAutomationRuns(automation.id)).toHaveLength(1)
    } finally {
      service.stop()
      db.close()
    }
  }
)

it('cancels a held dispatch before terminal creation, even if the queue is released later', async () => {
  const { store } = await storeWith()
  store.updateSettings({ lowPriorityWork: 'hold' })
  const { db, call, activeRunId } = createWorkerReleaseFixture(store)
  try {
    const task = db.tasks.createTask({ spec: 'Check changes', runId: activeRunId })
    const receipt = await call('orchestration.workerStart', {
      task: task.id,
      from: 'term_coord',
      agent: 'codex',
      priority: 'low'
    })
    if (!isStartReceipt(receipt)) {
      throw new Error('Missing dispatch')
    }
    const dispatch = receipt.dispatchId
    await call('orchestration.workerStop', { dispatch })
    store.updateSettings({ lowPriorityWork: 'run' })
    lowPriorityWork(store).drain()
    expect(db.workerDispatches.getWorkerDispatch(dispatch)).toMatchObject({
      state: 'stopped',
      agent_terminal_handle: null
    })
    expect(lowPriorityWork(store).waiting).toBe(0)
  } finally {
    db.close()
  }
})

it.each([true, false])(
  'keeps one held occurrence past restart and grace (one-time %s)',
  async (once) => {
    const { store, automation } = await storeWith({
      priority: 'low',
      missedRunGraceMinutes: 60,
      timezoneExplicit: true,
      bot: { botId: bot.id, runsIn: 'chat', chat: { sessionId: 'home-chat' }, resultsTo: 'chat' },
      ...(once ? { ...EVENT_ONLY_SCHEDULE, once: { by: Date.now() + 60_000 } } : {})
    })
    store.updateSettings({ lowPriorityWork: 'hold' })
    const launches: string[] = []
    const open = () =>
      new AutomationService(store, {
        terminalLauncher: {
          available: () => true,
          launch: async () => {
            throw new Error('Expected a chat run')
          }
        },
        botDispatcher: async ({ run }) => {
          launches.push(run.id)
          return {
            sessionKind: 'chat',
            chatSessionId: 'home-chat',
            workspaceId: 'f1',
            terminalSessionId: null
          }
        }
      })
    const runs = () => store.listAutomationRuns(automation.id)
    vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
    const before = open()
    before.start()
    await vi.waitFor(() => expect(lowPriorityWork(store).waiting).toBe(1))
    const id = runs()[0].id
    before.stop()
    vi.setSystemTime(new Date('2026-12-01T10:25:00Z'))
    const after = open()
    try {
      after.start()
      await vi.waitFor(() => expect(lowPriorityWork(store).waiting).toBe(1))
      expect(launches).toHaveLength(0)
      expect(runs()).toMatchObject([{ id, status: 'pending', priorityWait: 'hold' }])
      store.updateSettings({ lowPriorityWork: 'run' })
      lowPriorityWork(store).drain()
      await vi.waitFor(() => expect(runs()).toMatchObject([{ id, status: 'dispatched' }]))
      expect(launches).toHaveLength(1)
    } finally {
      after.stop()
    }
  }
)

it('defers a scheduled precheck until admission and still accepts Run now', async () => {
  const { store, automation } = await storeWith({
    priority: 'low',
    missedRunGraceMinutes: 60,
    precheck: { command: 'exit 1', timeoutSeconds: 5 }
  })
  store.updateSettings({ lowPriorityWork: 'hold' })
  vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
  const service = new AutomationService(store, {
    terminalLauncher: {
      available: () => true,
      launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'manual' })
    }
  })
  const runs = () => store.listAutomationRuns(automation.id)
  const scheduled = () => runs().find((run) => run.trigger === 'scheduled')
  try {
    service.start()
    await vi.waitFor(() => expect(lowPriorityWork(store).waiting).toBe(1))
    const manual = await service.runNow(automation.id)
    await vi.waitFor(() =>
      expect(runs().find((run) => run.id === manual.id)?.status).toBe('dispatched')
    )
    expect(scheduled()?.status).toBe('pending')
    expect(scheduled()?.precheckResult).toBeNull()
    store.updateSettings({ lowPriorityWork: 'run' })
    lowPriorityWork(store).drain()
    await vi.waitFor(() => expect(scheduled()?.status).toBe('skipped_precheck'))
    expect(scheduled()?.precheckResult).not.toBeNull()
  } finally {
    service.stop()
  }
})

it.each(['normal', 'high'] as const)(
  'does not delay a %s worker or automation during Hold',
  async (priority) => {
    const { store, automation } = await storeWith({ priority })
    store.updateSettings({ lowPriorityWork: 'hold' })
    const { db, call, activeRunId } = createWorkerReleaseFixture(store)
    const service = new AutomationService(store, {
      terminalLauncher: {
        available: () => true,
        launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'scheduled' })
      }
    })
    try {
      const task = db.tasks.createTask({ spec: 'Review changes', runId: activeRunId })
      const receipt = await call('orchestration.workerStart', {
        task: task.id,
        from: 'term_coord',
        agent: 'codex',
        ...(priority === 'high' ? { priority } : {})
      })
      expect(receipt).toMatchObject({ state: 'ready' })
      vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
      service.start()
      await vi.waitFor(() =>
        expect(store.listAutomationRuns(automation.id)).toMatchObject([{ status: 'dispatched' }])
      )
      expect(lowPriorityWork(store).waiting).toBe(0)
    } finally {
      service.stop()
      db.close()
    }
  }
)

it('reports a queued Look now instead of reporting a running session', () => {
  const lowPriority = new LowPriorityWork(() => 'slow')
  lowPriority.track({ id: 'worker', since: 1, active: () => true, start: () => {} })
  const store = new BotLookAroundStore({ read: () => null, write: async () => {} }, () => {})
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a queued look must never touch a provider or start a session.
  const runner = new BotLookAroundRunner({
    lowPriority,
    store,
    bots: () => [bot],
    turnRunning: () => false,
    now: () => Date.now()
  } as never)
  expect(runner.lookNow(bot.id)).toEqual({ queued: true, priorityWait: 'slow' })
  expect(upNextState(store.get(bot.id), undefined)).toMatchObject({
    running: false,
    priorityWait: 'slow'
  })
})

const launcher = {
  available: () => true,
  launch: async () => ({ workspaceId: 'r1::wt1', terminalSessionId: 'scheduled' })
}

it('rechecks Hold after a run waits for the previous precheck in its lane', async () => {
  const { store, automation } = await storeWith({
    priority: 'low',
    missedRunGraceMinutes: 60,
    precheck: { command: 'exit 1', timeoutSeconds: 5 }
  })
  const service = new AutomationService(store, { terminalLauncher: launcher })
  const lane = Promise.withResolvers<void>()
  const held = service.runInAutomationLane(automation.id, () => lane.promise)
  const current = () => store.listAutomationRuns(automation.id)[0]
  try {
    vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
    service.start()
    await vi.waitFor(() => expect(current()?.status).toBe('pending'))
    store.updateSettings({ lowPriorityWork: 'hold' })
    lane.resolve()
    await held
    await vi.waitFor(() =>
      expect(current()).toMatchObject({
        status: 'pending',
        priorityWait: 'hold',
        precheckResult: null
      })
    )
  } finally {
    lane.resolve()
    service.stop()
  }
})

it('admits a local owner shell during Hold without recording chat attribution', async () => {
  const { store, automation } = await storeWith({ priority: 'low' })
  store.updateSettings({ lowPriorityWork: 'hold' })
  const { runtime, db } = createWorkerReleaseFixture(store)
  const service = new AutomationService(store, { terminalLauncher: launcher })
  runtime.setAutomationService(service)
  try {
    const method = eraseRpcMethods(AUTOMATION_METHODS).find((m) => m.name === 'automation.runNow')
    if (!method || isStreamingMethod(method)) {
      throw new Error('Missing Run now')
    }
    await method.handler({ id: automation.id }, { runtime, caller: { kind: 'local-cli' } })
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatched')
    )
  } finally {
    service.stop()
    db.close()
  }
})

it.each(['automation.runNow', 'automation.rerun'])(
  'does not give a paired agent the owner exemption for %s',
  async (name) => {
    const { store, automation } = await storeWith({ priority: 'low' })
    const { runtime, db } = createWorkerReleaseFixture(store)
    const service = new AutomationService(store, { terminalLauncher: launcher })
    runtime.setAutomationService(service)
    try {
      const source = await service.runNow(automation.id)
      await vi.waitFor(() =>
        expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatched')
      )
      await service.markDispatchResult({ runId: source.id, status: 'completed' })
      store.updateSettings({ lowPriorityWork: 'hold' })
      vi.setSystemTime(Date.now() + 1000)
      const method = eraseRpcMethods(AUTOMATION_METHODS).find((m) => m.name === name)
      if (!method || isStreamingMethod(method)) {
        throw new Error('missing method')
      }
      await method.handler(
        { id: automation.id, automationId: automation.id, runId: source.id },
        {
          runtime,
          caller: { kind: 'paired-device', deviceId: 'device', agent: true },
          pairedDeviceId: 'device'
        }
      )
      await vi.waitFor(() =>
        expect(store.listAutomationRuns(automation.id)[0]).toMatchObject({
          status: 'pending',
          priorityWait: 'hold'
        })
      )
    } finally {
      service.stop()
      db.close()
    }
  }
)

it.each(['resume', 'promote'])(
  'reconciles a pending low run on %s without waiting for another occurrence',
  async (change) => {
    const { store, automation } = await storeWith({ priority: 'low', missedRunGraceMinutes: 60 })
    store.updateSettings({ lowPriorityWork: 'hold' })
    const open = () => new AutomationService(store, { terminalLauncher: launcher, tickMs: 50 })
    let service = open()
    const runs = () => store.listAutomationRuns(automation.id)
    try {
      vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
      service.start()
      await vi.waitFor(() => expect(lowPriorityWork(store).waiting).toBe(1))
      const id = runs()[0].id
      if (change === 'resume') {
        store.updateAutomation(automation.id, { enabled: false })
        service.stop()
        const recovered = Promise.withResolvers<void>()
        service = new AutomationService(store, {
          terminalLauncher: launcher,
          tickMs: 50,
          recoverWorkers: async () => recovered.resolve()
        })
        service.start()
        await recovered.promise
        await service.runInAutomationLane(automation.id, async () => {})
        store.updateAutomation(automation.id, { enabled: true })
        store.updateSettings({ lowPriorityWork: 'run' })
        lowPriorityWork(store).drain()
      } else {
        store.updateAutomation(automation.id, { priority: 'high' })
      }
      await vi.waitFor(() => expect(runs()).toMatchObject([{ id, status: 'dispatched' }]))
    } finally {
      service.stop()
    }
  }
)

it('starts ordinary schedules independently of worker recovery and omits implicit priority', async () => {
  const { store, automation } = await storeWith({ missedRunGraceMinutes: 60 })
  const { db, startWorker } = createWorkerReleaseFixture(store)
  const barrier = Promise.withResolvers<void>()
  const service = new AutomationService(store, {
    terminalLauncher: launcher,
    recoverWorkers: () => barrier.promise
  })
  try {
    const { dispatchId } = await startWorker()
    expect
      .soft(JSON.parse(db.workerDispatches.getWorkerDispatch(dispatchId)!.start_options))
      .not.toHaveProperty('priority')
    vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
    service.start()
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatched')
    )
  } finally {
    barrier.resolve()
    service.stop()
    db.close()
  }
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
  return { ...fixture, store, queue, submit }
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
    await queue.tick()
    const next = await submit()
    expect(db.workerDispatches.getWorkerDispatch(next)?.stage).toBe('waiting_priority')
  } finally {
    db.close()
  }
})

it('recovers an admitted dispatch before placement exactly once', async () => {
  const { runtime, db, queue, submit, store } = await workerHost()
  try {
    const id = await submit()
    db.db
      .prepare("UPDATE worker_dispatches SET stage='priority_admitted' WHERE dispatch_id=?")
      .run(id)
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
})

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
