import { OrchestrationRequestEvidence } from '../../cli/orchestration/identity/orchestration-compatibility-envelope'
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

it.each(['run', 'slow', 'hold'] as const)(
  'shares %s admission between a worker and a scheduled run',
  async (mode) => {
    const { store, automation } = await storeWith({ priority: 'low', missedRunGraceMinutes: 60 })
    store.updateSettings({ lowPriorityWork: mode })
    const { runtime, db, call, activeRunId } = createWorkerReleaseFixture(store)
    const queue = lowPriorityWork(store)
    queue.start()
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

it.each([
  ['normal', 'hold'],
  ['low', 'hold'],
  ['normal', 'slow'],
  ['low', 'slow']
] as const)(
  'checks the current priority after a %s run waits in its lane and the mode changes to %s',
  async (priority, mode) => {
    const { store, automation } = await storeWith({
      priority,
      missedRunGraceMinutes: 60,
      precheck: { command: 'exit 1', timeoutSeconds: 5 }
    })
    const recovery = Promise.withResolvers<void>()
    const service = new AutomationService(store, {
      terminalLauncher: launcher,
      recoverWorkers: () => recovery.promise
    })
    const lane = Promise.withResolvers<void>()
    const held = service.runInAutomationLane(automation.id, () => lane.promise)
    const current = () => store.listAutomationRuns(automation.id)[0]
    try {
      vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
      service.start()
      await vi.waitFor(() => expect(current()?.status).toBe('pending'))
      store.updateSettings({ lowPriorityWork: mode })
      lowPriorityWork(store).drain()
      store.updateAutomation(automation.id, { priority: 'low' })
      lane.resolve()
      await held
      await vi.waitFor(() =>
        expect(current()).toMatchObject({
          status: 'pending',
          priorityWait: mode,
          precheckResult: null
        })
      )
      expect(lowPriorityWork(store).waiting).toBe(1)
      store.updateSettings({ lowPriorityWork: 'run' })
      lowPriorityWork(store).drain()
      await vi.waitFor(() => expect(current()?.status).toBe('skipped_precheck'))
    } finally {
      lane.resolve()
      recovery.resolve()
      service.stop()
    }
  }
)

it.each(['hold', 'slow'] as const)(
  'reserves the local shell exemption for the owner during %s',
  async (mode) => {
    const { store, automation } = await storeWith({ priority: 'low' })
    const { runtime, db } = createWorkerReleaseFixture(store)
    const service = new AutomationService(store, { terminalLauncher: launcher })
    runtime.setAutomationService(service)
    const session = '55555555-5555-4555-8555-555555555555'
    const chat = new OrchestrationRequestEvidence({ ORCA_AGENT_SESSION_ID: session })
    const shell = new OrchestrationRequestEvidence({})
    const request = { remote: false, mutation: true, requestId: undefined }
    const latest = () => store.listAutomationRuns(automation.id)[0]
    try {
      const source = await service.runNow(automation.id)
      await vi.waitFor(() => expect(latest().status).toBe('dispatched'))
      await service.markDispatchResult({ runId: source.id, status: 'completed' })
      store.updateSettings({ lowPriorityWork: mode })
      const queue = lowPriorityWork(store)
      queue.start()
      queue.track({ id: 'worker', since: 1, active: () => true, start: () => {} })
      for (const name of ['automation.runNow', 'automation.rerun']) {
        const method = eraseRpcMethods(AUTOMATION_METHODS).find((m) => m.name === name)
        if (!method || isStreamingMethod(method)) {
          throw new Error('Missing manual launch')
        }
        const run = async (cli?: OrchestrationRequestEvidence) => {
          vi.setSystemTime(Date.now() + 1000)
          await method.handler(
            name === 'automation.runNow'
              ? { id: automation.id, callerSessionId: cli ? undefined : session }
              : { automationId: automation.id, runId: source.id },
            { runtime, caller: { kind: 'local-cli' }, ...cli?.envelopeFor(name, request) }
          )
        }
        await run(shell)
        await vi.waitFor(() => expect(latest().status).toBe('dispatched'))
        await service.markDispatchResult({ runId: latest().id, status: 'completed' })
        await run(chat)
        expect(latest()).toMatchObject({ status: 'pending', priorityWait: mode })
        if (name === 'automation.runNow') {
          // Older clients only sent the chat in the parameters.
          await run()
          expect(latest()).toMatchObject({ status: 'pending', priorityWait: mode })
        }
      }
    } finally {
      service.stop()
      db.close()
    }
  }
)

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
      if (change === 'promote') {
        expect(runs()[0].lowPriority).toBeUndefined()
        service.stop()
        store.updateSettings({ lowPriorityWork: 'slow' })
        service = open()
        service.start()
        expect(lowPriorityWork(store).has(id)).toBe(false)
      }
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

it('counts a resumed automation before granting the next Slow place', async () => {
  const { store, automation } = await storeWith({ priority: 'low' })
  let waiting = true
  const service = new AutomationService(store, {
    terminalLauncher: launcher,
    waitingForPerson: async () => waiting
  })
  const queue = lowPriorityWork(store)
  try {
    store.updateSettings({ lowPriorityWork: 'slow' })
    queue.start()
    const first = await service.runNow(automation.id)
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id)[0]?.status).toBe('dispatched')
    )
    await queue.tick()
    waiting = false
    const second = await service.runNow(automation.id, undefined, undefined, false)
    await service.runInAutomationLane(automation.id, async () => {})
    await queue.tick()
    expect(store.listAutomationRuns(automation.id).find((r) => r.id === second.id)?.status).toBe(
      'pending'
    )
    await service.markDispatchResult({ runId: first.id, status: 'completed' })
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id).find((r) => r.id === second.id)?.status).toBe(
        'dispatched'
      )
    )
  } finally {
    service.stop()
  }
})

it('keeps the owner exemption when priority changes while a manual run waits', async () => {
  const { store, automation } = await storeWith()
  const service = new AutomationService(store, { terminalLauncher: launcher })
  const barrier = Promise.withResolvers<void>()
  const lane = service.runInAutomationLane(automation.id, () => barrier.promise)
  try {
    store.updateSettings({ lowPriorityWork: 'hold' })
    const run = await service.runNow(automation.id)
    store.updateAutomation(automation.id, { priority: 'low' })
    barrier.resolve()
    await lane
    await vi.waitFor(() =>
      expect(store.listAutomationRuns(automation.id)[0]).toMatchObject({
        id: run.id,
        status: 'dispatched',
        lowPriority: true
      })
    )
  } finally {
    barrier.resolve()
    service.stop()
  }
})

it.each([
  'slow',
  'hold to slow',
  'hold to run',
  'worker',
  'headless chat',
  'dark wake',
  'lost window'
] as const)(
  'retains a saved occurrence until its launch surface is ready (%s)',
  async (scenario) => {
    const server = scenario === 'headless chat'
    const { store, automation } = await storeWith({
      priority: 'low',
      missedRunGraceMinutes: 60,
      launchSetupPatch: server ? { surface: 'chat' } : undefined
    })
    const queue = lowPriorityWork(store)
    store.updateSettings({ lowPriorityWork: 'hold' })
    vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
    const before = new AutomationService(store, { terminalLauncher: launcher })
    before.start()
    const runs = () => store.listAutomationRuns(automation.id)
    await vi.waitFor(() => expect(queue.waiting).toBe(1))
    const { id, scheduledFor, createdAt } = runs()[0]
    before.stop()
    const { db, runtime, call, activeRunId } = createWorkerReleaseFixture(store)
    const launches: string[] = []
    let ready = scenario === 'dark wake' || scenario === 'lost window'
    let settled = scenario !== 'dark wake'
    const recovered = Promise.withResolvers<void>()
    const after = new AutomationService(store, {
      tickMs: 50,
      allowRemoteHostScheduling: server,
      terminalLauncher: {
        available: () => ready,
        launch: async ({ run }) => {
          launches.push(run.id)
          return launcher.launch()
        }
      },
      chatDispatcher: async ({ run }) => {
        launches.push(run.id)
        return {
          workspaceId: 'r1::wt1',
          terminalSessionId: null,
          sessionKind: 'chat',
          chatSessionId: 'chat'
        }
      },
      recoverWorkers: async () => {
        await recoverPriorityWorkers(runtime)
        recovered.resolve()
      }
    })
    after.wakeGate.settled = () => settled
    const nextTick = () =>
      new Promise<void>((resolve) => {
        after.onTick = () => resolve()
      })
    const lane = Promise.withResolvers<void>()
    if (scenario === 'lost window') {
      void after.runInAutomationLane(automation.id, () => lane.promise)
    }
    try {
      if (!scenario.startsWith('hold')) {
        store.updateSettings({ lowPriorityWork: 'slow' })
      }
      after.start()
      await recovered.promise
      if (scenario.startsWith('hold')) {
        store.updateSettings({ lowPriorityWork: scenario === 'hold to run' ? 'run' : 'slow' })
        queue.drain()
      }
      await nextTick()
      if (scenario === 'lost window') {
        ready = false
        lane.resolve()
      }
      await nextTick()
      await after.runInAutomationLane(automation.id, async () => {})
      if (scenario === 'worker') {
        const task = db.tasks.createTask({ spec: 'Check changes', runId: activeRunId })
        const receipt = await call('orchestration.workerStart', {
          task: task.id,
          from: 'term_coord',
          priority: 'low',
          agent: 'codex'
        })
        if (!isStartReceipt(receipt)) {
          throw new Error('Missing dispatch')
        }
        expect(receipt.state).toBe('ready')
        db.workerReports.settleWorkerReport({
          taskId: task.id,
          dispatchId: receipt.dispatchId,
          outcome: 'succeeded',
          result: 'Done'
        })
      }
      if (!server) {
        expect(runs()).toMatchObject([{ id, createdAt, scheduledFor, status: 'pending' }])
        expect(launches).toHaveLength(0)
        expect(queue.waiting).toBe(1)
        ready = true
        settled = true
      }
      await vi.waitFor(() =>
        expect(runs()).toMatchObject([{ id, createdAt, scheduledFor, status: 'dispatched' }])
      )
      await nextTick()
      expect(launches).toEqual([id])
    } finally {
      lane.resolve()
      after.stop()
      db.close()
    }
  }
)

it.each([
  ['run', 'window'],
  ['slow', 'window'],
  ['run', 'wake'],
  ['slow', 'wake']
] as const)(
  'retains a low occurrence held in its lane until %s has a ready %s',
  async (mode, gate) => {
    const { store, automation } = await storeWith({ priority: 'low', missedRunGraceMinutes: 60 })
    const starts: string[] = []
    let available = true
    let settled = true
    const service = new AutomationService(store, {
      tickMs: 50,
      terminalLauncher: {
        available: () => available,
        launch: async ({ run }) => {
          starts.push(run.id)
          return launcher.launch()
        }
      }
    })
    const queue = lowPriorityWork(store)
    const lane = Promise.withResolvers<void>()
    const held = service.runInAutomationLane(automation.id, () => lane.promise)
    const runs = () => store.listAutomationRuns(automation.id)
    service.wakeGate.settled = () => settled
    try {
      store.updateSettings({ lowPriorityWork: 'run' })
      vi.setSystemTime(new Date('2026-11-30T10:25:00Z'))
      service.start()
      await vi.waitFor(() => expect(runs()[0]?.status).toBe('pending'))
      const { id, createdAt, scheduledFor } = runs()[0]
      store.updateSettings({ lowPriorityWork: 'hold' })
      lane.resolve()
      await held
      await vi.waitFor(() => expect(runs()[0]?.priorityWait).toBe('hold'))
      available = gate !== 'window'
      settled = gate !== 'wake'
      store.updateSettings({ lowPriorityWork: mode })
      queue.drain()
      await service.runInAutomationLane(automation.id, async () => {})
      expect(runs()).toMatchObject([{ id, createdAt, scheduledFor, status: 'pending' }])
      expect(queue.waiting).toBe(1)
      expect(starts).toEqual([])
      available = true
      settled = true
      await vi.waitFor(() =>
        expect(runs()).toMatchObject([{ id, createdAt, scheduledFor, status: 'dispatched' }])
      )
      await queue.tick()
      expect(starts).toEqual([id])
    } finally {
      lane.resolve()
      service.stop()
    }
  }
)
