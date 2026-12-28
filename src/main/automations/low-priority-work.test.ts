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
