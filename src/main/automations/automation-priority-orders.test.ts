import { expect, it, vi } from 'vitest'
import { getDefaultPersistedState } from '#shared/orca-profiles/constants'
import type { LowPriorityMode } from '#shared/job-priority'
import type { Store } from '../persistence/loading-store/store'
import {
  createAutomationRun,
  updateAutomationRun,
  listAutomationRuns,
  type AutomationRunOperations
} from '../persistence/scheduling-automations/automation-run-operations'
import {
  getAutomationScheduleSpreadMs,
  getLatestAutomationOccurrence,
  advanceAutomationNextRun
} from '../persistence/scheduling-automations/automation-schedule-operations'
import type { Automation } from '#shared/automations/automation-definition'
import { AutomationService } from './automation-service'
import { lowPriorityWork } from './low-priority-work'
import * as checks from './dispatch/precheck-runner'

const steps = [
  'due',
  'run',
  'slow',
  'hold',
  'restart',
  'close',
  'open',
  'sleep',
  'wake',
  'long',
  'pass',
  'fail',
  'end',
  'cancel',
  'owner',
  'edit',
  'off',
  'on',
  'normal',
  'high',
  'low',
  'worker',
  'ask',
  'answer',
  'finish',
  'holdOnSave'
] as const
type Step = (typeof steps)[number] | 'beforeSpread' | 'wakeAndRun' | 'afterSpread'
const hour = 3_600_000
const epoch = Date.UTC(2026, 0, 1)

function* orders(): Generator<Step[]> {
  for (const first of steps) {
    yield [first]
    for (const second of steps) {
      yield [first, second]
    }
  }
  // Explore transitions from a saved wait and from a lane with a later occurrence behind it.
  for (const prefix of [
    ['hold', 'due'],
    ['hold', 'due', 'close'],
    ['slow', 'worker', 'ask', 'due', 'answer'],
    ['long', 'due', 'due', 'hold'],
    ['holdOnSave', 'due']
  ] as const) {
    for (const action of [
      'restart',
      'pass',
      'fail',
      'worker',
      'due',
      'sleep',
      'normal',
      'high'
    ] as const) {
      for (const gate of ['close', 'sleep', 'due'] as const) {
        for (const release of ['run', 'slow', 'restart', 'end'] as const) {
          yield [...prefix, action, gate, release]
        }
      }
    }
  }
  let seed = 12345
  for (let i = 0; i < 180; i++) {
    yield Array.from({ length: 24 }, () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return i < 100
        ? steps[seed % steps.length]
        : (steps[Math.floor((seed / 2 ** 32) * (steps.length + 5))] ?? 'due')
    })
  }
}

async function replay(order: Step[], bypass = false, hourly = false) {
  const interval = hourly ? hour : 300_000
  const spread = hourly ? 47_490 : 0
  const slotAt = () => epoch + Math.floor((Date.now() - epoch) / interval) * interval
  vi.setSystemTime(epoch)
  const state = getDefaultPersistedState('')
  state.automations = [
    {
      id: 'schedule',
      name: 'Check',
      prompt: 'Check',
      agentId: 'claude',
      priority: 'low',
      precheck: { command: 'check', timeoutSeconds: 600 },
      projectId: 'repo',
      executionTargetType: 'local',
      executionTargetId: 'local',
      schedulerOwner: 'local_host_service',
      workspaceMode: 'existing',
      workspaceId: 'repo::work',
      baseBranch: null,
      reuseSession: false,
      timezone: 'UTC',
      timezoneExplicit: true,
      rrule: hourly ? '0 * * * *' : '*/5 * * * *',
      dtstart: epoch,
      enabled: true,
      nextRunAt: epoch + interval,
      missedRunPolicy: 'run_once_within_grace',
      missedRunGraceMinutes: hourly ? 10 : 60,
      createdAt: epoch,
      updatedAt: epoch
    }
  ]
  const capture = () =>
    structuredClone({
      at: Date.now(),
      mode: state.settings.lowPriorityWork,
      definition: schedule(),
      runs: rows(),
      starts,
      worker
    })
  const writes: ReturnType<typeof capture>[] = []
  const protectedAtCreation = new Set<string>()
  let restoring = false
  const operations: AutomationRunOperations = {
    state,
    flush: () => {
      if (!restoring && !bypass) {
        writes.push(capture())
      }
    },
    recordManualRun: () => {},
    getWorkspaceDisplayName: () => null
  }
  const schedule = () => state.automations[0]
  const rows = () => state.automationRuns
  const starts: string[] = []
  const due = new Map<number, string>()
  const waited = new Set<string>()
  const interrupted = new Set<string>()
  const violations: string[] = []
  const worker = { state: 'idle', since: epoch }
  let available = true
  let awake = true
  let holdOnSave = false
  let blocked: PromiseWithResolvers<boolean> | undefined
  let service!: AutomationService
  let queue!: ReturnType<typeof lowPriorityWork>
  let serial = 0
  state.settings.lowPriorityWork = 'run'
  function mode(value: LowPriorityMode) {
    state.settings.lowPriorityWork = value
    queue.drain()
  }
  function checkStart(id: string) {
    const busy =
      worker.state === 'working' ||
      rows().some((r) => r.lowPriority && (r.status === 'dispatching' || r.status === 'dispatched'))
    if (
      state.settings.lowPriorityWork === 'hold' ||
      (state.settings.lowPriorityWork === 'slow' && busy)
    ) {
      violations.push(`no capacity for ${id}`)
    }
  }
  const parts = {
    createAutomationRun(...args: Parameters<Store['parts']['automations']['createAutomationRun']>) {
      args[4] = String(++serial)
      const created = createAutomationRun(operations, ...args)
      if (
        !restoring &&
        !args[0].historyOnly &&
        created.lowPriority &&
        !created.ownerRun &&
        state.settings.lowPriorityWork !== 'run'
      ) {
        protectedAtCreation.add(created.id)
      }
      return created
    },
    updateAutomationRun(result: Parameters<typeof updateAutomationRun>[1]) {
      const row = rows().find((r) => r.id === result.runId)
      if (result.status === 'dispatching' && row?.priorityWait && (!awake || !available)) {
        violations.push('released before readiness')
      }
      if (result.status === 'dispatching' && result.lowPriority && !row?.ownerRun) {
        checkStart(result.runId)
      }
      if (
        result.priorityWait &&
        (row?.ownerRun || schedule().priority !== 'low' || state.settings.lowPriorityWork === 'run')
      ) {
        violations.push('unexpected wait')
      }
      return updateAutomationRun(operations, result)
    },
    getAutomationScheduleSpreadMs: (a: Automation, at: number) =>
      getAutomationScheduleSpreadMs(a, 'runtime', at),
    getLatestAutomationOccurrence: (a: Automation, at: number) =>
      getLatestAutomationOccurrence(a, 'runtime', at),
    advanceAutomationNextRun: (id: string, now: number) =>
      advanceAutomationNextRun(state, operations.flush, id, 'runtime', now),
    recordRepeatedAutomationSkip: () => null
  }
  function watchWorker() {
    const job = {
      id: 'worker',
      since: worker.since,
      start: () => {
        checkStart('worker')
        worker.state = 'working'
      },
      active: () =>
        worker.state === 'asking' ? ('suspended' as const) : worker.state === 'working'
    }
    if (worker.state === 'pending') {
      queue.enqueue(job)
    } else if (worker.state !== 'idle') {
      queue.track(job, worker.state === 'asking')
    }
  }
  function boot() {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the simulated store implements the scheduler's local repository and run operations.
    const store = {
      getSettings: () => state.settings,
      getRepos: () => [{ id: 'repo', path: '/repo' }],
      automationOwnerPrecondition: () => undefined,
      getProjectHostSetups: () => [],
      listAutomations: () => state.automations,
      listAutomationRuns: () => listAutomationRuns(state),
      parts: { automations: parts },
      flushPendingOrThrowAsync: async () => {
        if (holdOnSave && rows().some((r) => r.trigger === 'scheduled' && r.status === 'pending')) {
          holdOnSave = false
          mode('hold')
        }
      }
    } as unknown as Store
    queue = lowPriorityWork(store)
    if (bypass) {
      queue.enqueue = (job) => {
        job.start()
        return false
      }
    }
    service = new AutomationService(store, {
      tickMs: 1,
      terminalLauncher: {
        available: () => available,
        launch: async ({ run }) => {
          starts.push(run.id)
          return { workspaceId: 'repo::work', terminalSessionId: run.id }
        }
      }
    })
    service.wakeGate.settled = () => awake
    service.start()
    watchWorker()
  }
  function unblock(pass: boolean) {
    blocked?.resolve(pass)
    blocked = undefined
  }
  async function stop() {
    service.stop()
    unblock(true)
    await service.runInAutomationLane('schedule', async () => {})
  }
  function restart() {
    for (const row of rows()) {
      if (row.status === 'pending' && !row.priorityWait) {
        interrupted.add(row.id)
      }
      if (row.status === 'dispatching' || (row.status === 'pending' && row.trigger === 'manual')) {
        parts.updateAutomationRun({
          runId: row.id,
          status: 'dispatch_failed',
          error: 'Interrupted'
        })
      }
    }
    boot()
  }
  async function tick() {
    const slot = slotAt()
    const expected =
      awake && schedule().enabled && slot > epoch && Date.now() >= slot + spread && !due.has(slot)
    const prior = rows().find((r) => r.trigger === 'scheduled' && r.priorityWait)
    await vi.advanceTimersByTimeAsync(1)
    if (expected) {
      const issued = rows().find((r) => r.trigger === 'scheduled' && r.scheduledFor === slot)
      // An edit can retire the old definition and issue a new occurrence for the replacement.
      const replaced =
        prior && rows().some((r) => r.id === prior.id && r.errorCode === 'automationChanged')
      const row = replaced && issued ? issued : (prior ?? issued)
      if (!row) {
        throw new Error(`missing due occurrence ${slot}`)
      }
      due.set(slot, row.id)
    }
    const waiting = rows().filter((r) => r.priorityWait)
    if (schedule().enabled && awake && available && !blocked) {
      for (const row of rows()) {
        if (row.status === 'pending' && (row.ownerRun || schedule().priority !== 'low')) {
          violations.push('priority delayed exempt work')
        }
      }
    }
    if (waiting.some((row) => row.ownerRun)) {
      throw new Error('owner run saved with wait')
    }
    if (waiting.length > 1) {
      throw new Error('duplicate scheduled waits')
    }
    for (const row of waiting) {
      waited.add(row.id)
    }
    if (
      schedule().enabled &&
      awake &&
      queue.waiting > waiting.length + Number(worker.state === 'pending')
    ) {
      violations.push('queue without saved wait')
    }
    for (const row of rows()) {
      if (waited.has(row.id) && row.errorCode === 'noDispatchHost') {
        violations.push('lost wait without window')
      }
    }
    if (violations.length) {
      throw new Error(violations.join(', '))
    }
  }
  const precheck = vi
    .spyOn(checks, 'runAutomationPrecheck')
    .mockImplementation(async ({ precheck }) => {
      const start = Date.now()
      const pass = blocked ? await blocked.promise : true
      return {
        ...checks.failedPrecheckResult(precheck, start, ''),
        error: null,
        exitCode: pass ? 0 : 1
      }
    })
  boot()
  try {
    for (const step of order) {
      switch (step) {
        case 'run':
        case 'slow':
        case 'hold':
          mode(step)
          break
        case 'due':
          vi.setSystemTime(slotAt() + interval + (hourly ? 60_000 : 0))
          break
        case 'beforeSpread':
          vi.setSystemTime(slotAt() + hour + 10_000)
          break
        case 'wakeAndRun':
          awake = true
          mode('run')
          break
        case 'afterSpread':
          vi.setSystemTime(slotAt() + 70_000)
          break
        case 'holdOnSave':
          holdOnSave = true
          break
        case 'close':
        case 'open':
          available = step === 'open'
          break
        case 'sleep':
        case 'wake':
          awake = step === 'wake'
          break
        case 'long':
          blocked ??= Promise.withResolvers<boolean>()
          break
        case 'pass':
        case 'fail':
          unblock(step === 'pass')
          break
        case 'restart':
          await stop()
          restart()
          break
        case 'owner':
          await service.runNow('schedule')
          break
        case 'cancel':
        case 'end': {
          const row = rows().find((r) => r.status === 'dispatched')
          if (row) {
            await service.markDispatchResult(
              step === 'cancel'
                ? { runId: row.id, status: 'dispatch_failed', cancel: true, error: 'Cancelled' }
                : { runId: row.id, status: 'completed' }
            )
          }
          break
        }
        case 'low':
        case 'normal':
        case 'high':
        case 'off':
        case 'on':
        case 'edit':
          state.automations[0] = { ...schedule() }
          if (step === 'off' || step === 'on') {
            schedule().enabled = step === 'on'
          } else if (step === 'edit') {
            schedule().prompt += '!'
          } else {
            schedule().priority = step
          }
          service.reconcilePriority()
          break
        case 'worker':
          if (worker.state === 'idle') {
            worker.state = 'pending'
            worker.since = Date.now()
            watchWorker()
          }
          break
        case 'finish':
          worker.state = 'idle'
          queue.finish('worker')
          break
        case 'ask':
          if (worker.state === 'working') {
            worker.state = 'asking'
          }
          break
        case 'answer':
          if (worker.state === 'asking') {
            worker.state = 'working'
          }
          break
      }
      await tick()
    }
    holdOnSave = false
    available = awake = true
    schedule().enabled = true
    mode('run')
    unblock(true)
    await tick()
    await tick()
    expect(queue.waiting).toBe(0)
    expect(worker.state).not.toBe('pending')
    expect(
      rows().filter((r) => r.status === 'pending' || r.status === 'dispatching' || r.priorityWait)
    ).toEqual([])
    expect(new Set(starts).size).toBe(starts.length)
    const occurrences = rows()
      .filter((r) => r.trigger === 'scheduled' && starts.includes(r.id))
      .map((r) => r.scheduledFor)
    expect(new Set(occurrences).size).toBe(occurrences.length)
    for (const [slot, id] of due) {
      const row = rows().find((r) => r.id === id)
      if (
        !row ||
        (row.scheduledFor !== slot &&
          rows().some((r) => r.scheduledFor === slot && r.trigger === 'scheduled'))
      ) {
        throw new Error(`lost or repeated occurrence ${slot}`)
      }
      if (
        !starts.includes(id) &&
        row.status !== 'skipped_precheck' &&
        row.status !== 'skipped_missed' &&
        row.error !== 'Interrupted' &&
        !(
          interrupted.has(row.id) &&
          !waited.has(row.id) &&
          row.status === 'dispatch_failed' &&
          rows().some((r) => r.trigger === 'scheduled' && r.scheduledFor > slot)
        ) &&
        !['earlierRunQueued', 'automationChanged', 'noDispatchHost'].includes(row.errorCode ?? '')
      ) {
        throw new Error(JSON.stringify(row))
      }
    }
    // A late queue writer must leave a claimed or cancelled row untouched.
    for (const row of rows()) {
      const late = updateAutomationRun(operations, {
        runId: row.id,
        status: 'pending',
        priorityWait: 'hold'
      })
      if (late.status !== row.status || late.priorityWait) {
        throw new Error('late queue write reopened a run')
      }
    }
    const result = { starts: [...starts], rows: rows(), schedule: schedule() }
    restoring = true
    for (const [index, write] of writes.entries()) {
      await stop()
      state.automations = [write.definition]
      state.automationRuns = write.runs
      state.settings.lowPriorityWork = write.mode
      starts.splice(0, starts.length, ...write.starts)
      Object.assign(worker, write.worker)
      const pending = rows().find(
        (r) =>
          r.trigger === 'scheduled' &&
          r.status === 'pending' &&
          (r.priorityWait || protectedAtCreation.has(r.id))
      )
      const held = pending && schedule().enabled
      vi.setSystemTime(hourly && held ? write.at + 29 * 60_000 : write.at)
      restart()
      await vi.advanceTimersByTimeAsync(1)
      mode('run')
      await vi.advanceTimersByTimeAsync(2)
      if (held && !starts.includes(pending.id)) {
        throw new Error(`write ${index + 1} lost held run ${pending.id} at restart`)
      }
      if (
        queue.waiting ||
        new Set(starts).size !== starts.length ||
        violations.length ||
        rows().some((row) => row.priorityWait && schedule().enabled)
      ) {
        throw new Error(`write ${index + 1} stranded or repeated a launch ${violations.join(', ')}`)
      }
    }
    return result
  } finally {
    await stop()
    precheck.mockRestore()
  }
}

it('preserves occurrences and capacity across scheduler and restart orderings', async () => {
  await import('./dispatch/automation-dispatch-request')
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const errors = new Map<string, string>()
    const wakes: Step[][] = []
    for (const mode of ['hold', 'run'] as const) {
      for (const release of [['wakeAndRun'], ['wake', 'run']] as const) {
        wakes.push([mode, 'due', 'sleep', 'due', 'beforeSpread', ...release, 'afterSpread'])
      }
    }
    wakes.push(['hold', 'due', 'run'])
    for (const mode of ['hold', 'slow'] as const) {
      wakes.push([mode, 'worker', 'due', 'finish', 'run'])
    }
    for (const order of [...wakes, ...orders()]) {
      try {
        const hourly = wakes.includes(order)
        const result = await replay(order, false, hourly)
        if (!order.some((s) => s === 'hold' || s === 'slow' || s === 'holdOnSave')) {
          expect(result).toEqual(await replay(order, true, hourly))
        }
      } catch (error) {
        const message = String(error) + (order.includes('wakeAndRun') ? ' (release first)' : '')
        if (!errors.has(message)) {
          errors.set(message, order.join(' → '))
        }
        if (errors.size === 14) {
          break
        }
      }
    }
    expect([...errors]).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
