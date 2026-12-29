import { holdsLowPrioritySlot, jobActivity } from './job-admission'
import { lowPriorityWork } from './low-priority-work'
import { AutomationDispatchCancelledError } from './dispatch/automation-dispatch-cancelled-error'
import type { Store } from '../persistence/loading-store/store'
import {
  isFinalAutomationRunStatus,
  type AutomationDispatchResult,
  type AutomationRun,
  type AutomationRunStarter
} from '../../shared/automations/history/automation-run'
import type { Automation } from '../../shared/automations/automation-definition'
import {
  captureLegacyRunTarget,
  resolveAutomationRunTarget,
  type AutomationRunTargetResult
} from './ownership/run-target-resolution'
import { writeAutomationRunUsage } from './run-history/run-usage-collection'
import type * as Launch from './launch/automation-launch'
import { runKeyedSerializedOperation } from '../../shared/concurrency/keyed-serialized-operations'
import { createCoalescingKeyedRunner } from '../../shared/concurrency/coalescing-keyed-runner'
import { clearAutomationDispatchTokens } from './ownership/dispatch-tokens'
import { AutomationRunCompletionWatcher } from './observation/run-completion-watcher'
import {
  holdRestartCatchUp,
  settleRestartCatchUp,
  type RestartCatchUp
} from './dispatch/automation-restart-catch-up'
import { createAutomationRunWriter, type CancellableRunWriter } from './run-history/run-writer'
import { reportAutomationScheduleDrift } from './dispatch/schedule-drift-report'
import {
  canDispatchTo,
  describeScheduledTickRefusal,
  recordRefusedAutomationRun
} from './dispatch/dispatch-refusal'
import type { RunTerminalRetention } from './terminal-retention/run-terminal-retention'
import { AutomationWakeGate } from './dispatch/automation-wake-settle'
import type { AutomationsChangedPayload } from '../../shared/remote-runtime/session-graph/runtime-client-events'
import type { AutomationRunEvent } from '../../shared/automation-event-triggers'
import { errorMessage } from '../../shared/errors/error-message'
import {
  runForEvent,
  type AutomationOnceEffects,
  type AutomationTriggerRunContext,
  type EventRunOptions
} from './automation-trigger-runs'
import { manualRunOccurrence } from './automation-rerun'
import { runDueAutomations } from './automation-due-runs'
import type { AutomationServiceOptions } from './automation-service-options'

const DEFAULT_TICK_MS = 60 * 1000

export class AutomationService {
  private readonly lowJobs = new Set<string>()
  private readonly tickMs: number
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly duePasses = createCoalescingKeyedRunner<void>()
  private stopped = false
  private dispatchGeneration = 0
  private readonly allowRemoteHostScheduling: boolean
  /** Settled by the first admitted pass: held rows rerun within Grace, stranded owners hear of it. */
  private restartCatchUp: RestartCatchUp | null = null
  private readonly automationLanes = new Map<string, Promise<void>>()
  private readonly precheckingRuns = new Map<string, string>()
  private readonly precheckRemovals = new Map<string, Promise<void>>()
  /** Shares this service's lanes and tick; `drain` closes unused completed run terminals. */
  readonly runTerminalRetention: RunTerminalRetention | null
  /** A bot's waits: their cards in its Chat, their expiry and removal. */
  once: AutomationOnceEffects | null = null
  /** Other schedules on this tick, such as bots' Look around; called while the scheduler runs. */
  onTick: (() => void) | null = null
  private readonly runs: CancellableRunWriter
  private readonly completionWatcher: AutomationRunCompletionWatcher | null
  /** Desktop automation traffic holds this lease to defer queued external probes. */
  externalProbePriority: (<T>(run: () => T) => T) | null = null
  readonly wakeGate = new AutomationWakeGate()

  constructor(
    private readonly store: Store,
    private readonly opts: AutomationServiceOptions = {}
  ) {
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS
    this.allowRemoteHostScheduling = opts.allowRemoteHostScheduling ?? false
    this.runs = createAutomationRunWriter(store, opts.onAutomationsChanged ?? null)
    this.completionWatcher = opts.terminalObserver
      ? new AutomationRunCompletionWatcher({
          observer: opts.terminalObserver,
          readRun: (automationId, runId) =>
            this.store.listAutomationRuns(automationId).find((entry) => entry.id === runId) ?? null,
          markDispatchResult: (result, onAccepted) => this.markDispatchResult(result, onAccepted),
          isHostQuitting: opts.isHostQuitting
        })
      : null
    this.runTerminalRetention = opts.runTerminalRetention?.(this) ?? null
  }

  publishAutomationsChanged(payload: AutomationsChangedPayload = {}): void {
    this.opts.onAutomationsChanged?.(payload)
  }

  start(): void {
    if (this.timer) {
      return
    }
    this.stopped = false
    const queue = lowPriorityWork(this.store)
    this.timer = setInterval(() => {
      queue.retryRecovery()
      this.onTick?.()
      void this.evaluateDueRuns()
      void this.runTerminalRetention?.sweep()
    }, this.tickMs)
    const { reconciled, catchUp } = holdRestartCatchUp(this.store, Boolean(this.completionWatcher))
    this.restartCatchUp = catchUp
    for (const run of reconciled) {
      const { status, lowPriority } = run
      if (holdsLowPrioritySlot({ kind: 'automation', status, lowPriority })) {
        this.lowJobs.add(run.id)
        queue.track({ ...this.lowJob(run), start: () => {} })
      }
    }
    // Settles unclaimed pending rows before catch-up could claim one again.
    this.completionWatcher?.reconcileRetainedRuns(reconciled)
    reportAutomationScheduleDrift(this.store.listAutomations())
    queue.start(async () => {
      this.reconcilePriority()
      await this.opts.recoverWorkers?.()
    })
    if (this.availableLauncher()) {
      void this.evaluateDueRuns()
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      lowPriorityWork(this.store).stop()
    }
    this.dispatchGeneration += 1
    for (const id of this.lowJobs) {
      lowPriorityWork(this.store).forget(id)
    }
    this.lowJobs.clear()
    this.completionWatcher?.dispose()
    clearInterval(this.timer ?? undefined)
    this.timer = null
  }

  /** With `rerunRunId`, retries that finished run for its own time and event. */
  async runNow(
    automationId: string,
    startedBy?: AutomationRunStarter,
    rerunRunId?: string,
    ownerRun = true
  ): Promise<AutomationRun> {
    const generation = this.dispatchGeneration
    const listed = this.store.listAutomations().find((entry) => entry.id === automationId)
    if (!listed) {
      throw new Error('Automation not found.')
    }
    const automation = captureLegacyRunTarget(this.store, listed, this.allowRemoteHostScheduling)
    const target = this.resolveTarget(automation)
    const run = await this.runs.createRun(
      automation,
      ...manualRunOccurrence(this.store, automation, startedBy, rerunRunId, ownerRun)
    )
    // The saved pending row is the acknowledgement; the lane owns execution behind earlier launches.
    this.launchInLane(automation, ownerRun ? { ...run, ownerRun: true } : run, target, generation)
    return run
  }

  /** Detached so due runs start together; every failure after createRun settles the row. */
  private launchInLane(
    automation: Automation,
    run: AutomationRun,
    target: AutomationRunTargetResult,
    generation: number,
    afterCreate?: () => Promise<unknown>
  ): void {
    void (async () => {
      // A blocked lane must not defer the schedule advance.
      await afterCreate?.()
      await this.requestDispatch(automation, run, target, generation)
    })()
      .catch((error: unknown) => this.recordFailedLaunch(run, generation, error))
      .catch((writeError: unknown) =>
        console.error('[automations] could not record a failed launch', writeError)
      )
  }

  /** Only an unlaunched run of this generation fails; a flush error after launch is not a launch failure. */
  private recordFailedLaunch(run: AutomationRun, generation: number, error: unknown) {
    const current = this.store.listAutomationRuns(run.automationId).find((r) => r.id === run.id)
    if (
      (current?.status === 'pending' || current?.status === 'dispatching') &&
      !this.stopped &&
      generation === this.dispatchGeneration &&
      !(error instanceof AutomationDispatchCancelledError)
    ) {
      return this.markDispatchResult({
        runId: run.id,
        status: 'dispatch_failed',
        error: errorMessage(error)
      })
    }
    return undefined
  }

  /** One run per source event; null when the automation no longer takes it (removed, paused, trigger gone). */
  runForEvent(automationId: string, event: AutomationRunEvent, gate?: EventRunOptions) {
    return runForEvent(this.triggerRunContext(), automationId, event, gate)
  }

  async recordRefusedRun(automationId: string): Promise<void> {
    const automation = this.store.listAutomations().find((entry) => entry.id === automationId)
    if (automation) {
      await recordRefusedAutomationRun({
        store: this.store,
        runs: this.runs,
        automation,
        allowRemoteHostScheduling: this.allowRemoteHostScheduling
      })
    }
  }

  async markDispatchResult(
    result: AutomationDispatchResult,
    onAccepted?: (run: AutomationRun) => void
  ): Promise<AutomationRun> {
    const { run, committed } = await this.runs.commitRun(result, onAccepted)
    if (!committed) {
      return run
    }
    clearAutomationDispatchTokens(run.automationId, run.id)
    if (!isFinalAutomationRunStatus(run.status)) {
      if (run.status === 'dispatched') {
        this.completionWatcher?.watch(run)
      }
      return run
    }
    this.completionWatcher?.forget(run.id)
    if (this.lowJobs.delete(run.id)) {
      lowPriorityWork(this.store).finish(run.id)
    }
    // Duplicate completion effects must not recalculate usage with a later attribution window.
    if (run.usage) {
      return run
    }
    return await writeAutomationRunUsage({
      store: this.store,
      runs: this.runs,
      run,
      claudeUsage: this.opts.claudeUsage ?? null,
      codexUsage: this.opts.codexUsage ?? null
    })
  }

  readonly moveRunChat: CancellableRunWriter['moveChat'] = (...args) => this.runs.moveChat(...args)

  /** A tick during a pass queues one more pass at that tick's time; later ticks replace it, so a pass spanning two or more ticks catches up only the newest one. */
  private evaluateDueRuns(): Promise<void> {
    const now = Date.now()
    return this.duePasses('due', 'due', async () => {
      // A run started in a dark wake is cut off by the next sleep.
      if (this.stopped || !this.wakeGate.admits(this.store)) {
        return
      }
      const generation = this.dispatchGeneration
      if (this.availableLauncher()) {
        this.completionWatcher?.markTerminalSurfaceReady()
      }
      const pass = {
        ctx: this.triggerRunContext(this.wakeGate.takeDelayMs(now, this.tickMs)),
        now,
        isActive: () => !this.stopped && generation === this.dispatchGeneration,
        captureTarget: (listed: Automation) =>
          captureLegacyRunTarget(this.store, listed, this.allowRemoteHostScheduling),
        alert: (automation: Automation) => this.opts.onRunNotLaunched?.(automation)
      }
      const catchUp = this.restartCatchUp
      this.restartCatchUp = null
      const queue = lowPriorityWork(this.store)
      await settleRestartCatchUp(catchUp, pass)
      await runDueAutomations(pass)
      if (!queue.idle) {
        await queue.tick()
      }
    }).catch((error: unknown) => console.error('[automations] scheduler pass failed', error))
  }

  /** Captures the dispatch generation, so a stop() while it waits cancels the launch. */
  private triggerRunContext(wakeGateDelayMs = 0): AutomationTriggerRunContext {
    const generation = this.dispatchGeneration
    return {
      store: this.store,
      runs: this.runs,
      wakeGateDelayMs,
      inLane: (automationId, operation) => this.runInAutomationLane(automationId, operation),
      describeRefusal: (target) => {
        const canDispatch = canDispatchTo(
          { repo: Boolean(this.availableLauncher()), bot: Boolean(this.opts.botDispatcher) },
          target
        )
        return describeScheduledTickRefusal(this.store, { target, canDispatch })
      },
      resolveTarget: this.resolveTarget,
      reconcileWaiting: (automation, run) => {
        if (!this.lowJobs.has(run.id)) {
          this.launchInLane(automation, run, this.resolveTarget(automation), generation)
        } else if (automation.priority !== 'low') {
          lowPriorityWork(this.store).promote(run.id)
        }
      },
      dispatch: (automation, run, target) =>
        this.requestDispatch(automation, run, target, generation),
      launch: (automation, run, target, afterCreate) =>
        this.launchInLane(automation, run, target, generation, afterCreate),
      once: this.once
    }
  }

  private readonly resolveTarget = (automation: Automation): AutomationRunTargetResult =>
    resolveAutomationRunTarget(this.store, automation, {
      allowRemoteHostScheduling: this.allowRemoteHostScheduling
    })

  /** The terminal launcher, while a window graph can hold run terminals. */
  private availableLauncher(): Launch.AutomationLauncher | null {
    return this.opts.terminalLauncher?.available() ? this.opts.terminalLauncher.launch : null
  }

  /** Serialize dispatch and retention per automation until launch, without holding the lane during agent work. */
  runInAutomationLane<T>(automationId: string, operation: () => Promise<T>): Promise<T> {
    return runKeyedSerializedOperation(this.automationLanes, automationId, operation)
  }

  /** A delete during a precheck must take effect before that check can start an agent. */
  runAutomationRemoval<T>(
    automationId: string,
    operation: (precheckingRunId?: string) => Promise<T>
  ): Promise<T> {
    const runId = this.precheckingRuns.get(automationId)
    return runId
      ? runKeyedSerializedOperation(this.precheckRemovals, automationId, () => operation(runId))
      : this.runInAutomationLane(automationId, operation)
  }

  reconcilePriority(automationId?: string): void {
    if (this.stopped) {
      return
    }
    const definitions = new Map(this.store.listAutomations().map((a) => [a.id, a]))
    const queue = lowPriorityWork(this.store)
    for (const run of this.store.listAutomationRuns(automationId).toReversed()) {
      if (!run.priorityWait || run.status !== 'pending') {
        continue
      }
      const automation = definitions.get(run.automationId)
      if (!automation?.enabled) {
        this.lowJobs.delete(run.id)
        queue.forget(run.id)
      } else if (!this.lowJobs.has(run.id)) {
        this.launchInLane(automation, run, this.resolveTarget(automation), this.dispatchGeneration)
      } else if (automation.priority !== 'low') {
        queue.promote(run.id)
      }
    }
  }

  private readonly snapshots = new WeakMap<object, Map<string, AutomationRun>>()
  private snapshot(pass: object, id: string) {
    let rows = this.snapshots.get(pass)
    if (!rows) {
      rows = new Map(this.store.listAutomationRuns().map((run) => [run.id, run]))
      this.snapshots.set(pass, rows)
    }
    return rows.get(id)
  }

  private lowJob(run: AutomationRun) {
    return {
      id: run.id,
      since: run.createdAt,
      active: async (pass: object) => {
        const current = this.snapshot(pass, run.id)
        if (!current || isFinalAutomationRunStatus(current.status)) {
          this.lowJobs.delete(run.id)
          return false
        }
        const { status, lowPriority } = current
        const waitingForPerson =
          status === 'dispatched' && (await this.opts.waitingForPerson?.(current))
        return (
          status === 'pending' ||
          jobActivity({ kind: 'automation', status, lowPriority, waitingForPerson })
        )
      }
    }
  }

  private requestDispatch(
    automation: Automation,
    run: AutomationRun,
    target: AutomationRunTargetResult,
    generation: number,
    inLane = false
  ): Promise<AutomationRun> {
    if (!inLane && (!run.lowPriority || run.status !== 'pending')) {
      return this.dispatchInLane(automation, run, target, generation)
    }
    if (this.lowJobs.has(run.id) || this.stopped || generation !== this.dispatchGeneration) {
      return Promise.resolve(run)
    }
    this.lowJobs.add(run.id)
    let launching: Promise<AutomationRun> | undefined
    const queue = lowPriorityWork(this.store)
    const job: Parameters<typeof queue.enqueue>[0] = {
      ...this.lowJob(run),
      ready:
        (run.priorityWait || inLane) && !run.ownerRun
          ? () =>
              (run.trigger !== 'scheduled' || this.wakeGate.settled()) &&
              (Boolean(automation.bot) ||
                this.allowRemoteHostScheduling ||
                Boolean(this.availableLauncher()))
          : undefined,
      waiting: (pass) => {
        const current = this.snapshot(pass, run.id)
        if (current?.status !== 'pending') {
          this.lowJobs.delete(run.id)
          return 'remove'
        }
        return 'keep'
      },
      start: () => {
        launching = this.dispatchInLane(automation, run, target, generation)
        void launching.then(
          (result) => {
            if (isFinalAutomationRunStatus(result.status)) {
              this.lowJobs.delete(run.id)
              queue.finish(run.id)
            }
          },
          (error) => this.recordFailedLaunch(run, generation, error)
        )
      }
    }
    if (inLane) {
      queue.track(job)
    } else {
      queue.enqueue(job, { priority: automation.priority, ownerRun: run.ownerRun })
    }
    return launching ?? Promise.resolve(run)
  }

  private dispatchInLane(
    automation: Automation,
    run: AutomationRun,
    target: AutomationRunTargetResult,
    generation: number
  ): Promise<AutomationRun> {
    return this.runInAutomationLane(automation.id, async () => {
      const { requestAutomationDispatch, runAutomationRequestPrecheck } =
        await import('./dispatch/automation-dispatch-request')
      const deferred = () =>
        this.lowJobs.has(run.id) && lowPriorityWork(this.store).deferIfUnavailable(run.id)
      if (deferred()) {
        return run
      }
      return requestAutomationDispatch(
        {
          store: this.store,
          runs: this.runs,
          isActive: () => !this.stopped && generation === this.dispatchGeneration,
          beforeClaim: (current, pending) => {
            if (deferred()) {
              return Promise.resolve(pending)
            }
            if (current.priority !== 'low') {
              if (this.lowJobs.delete(run.id)) {
                lowPriorityWork(this.store).finish(run.id)
              }
              return undefined
            }
            const queue = lowPriorityWork(this.store)
            if (!queue.has(run.id)) {
              void this.requestDispatch(
                current,
                { ...pending, ownerRun: run.ownerRun },
                target,
                generation,
                true
              )
            }
            const reason = queue.recheck(run.id, {
              priority: current.priority,
              ownerRun: run.ownerRun
            })
            if (reason) {
              return this.runs.updateRun({
                runId: pending.id,
                status: 'pending',
                lowPriority: true,
                priorityWait: reason
              })
            }
            return undefined
          },
          launcher: () => this.availableLauncher(),
          botDispatcher: this.opts.botDispatcher ?? null,
          chatDispatcher:
            this.allowRemoteHostScheduling || this.availableLauncher()
              ? (this.opts.chatDispatcher ?? null)
              : null,
          resolveTarget: this.resolveTarget,
          ...(this.opts.onRunRefused ? { onRunRefused: this.opts.onRunRefused } : {}),
          onLaunchTimedOut: () => this.opts.onRunNotLaunched?.(automation),
          runPrecheck: (signal) => {
            this.precheckingRuns.set(automation.id, run.id)
            return runAutomationRequestPrecheck(
              this.store,
              automation.id,
              run.id,
              this.resolveTarget,
              signal,
              this.opts.botPrecheckHomeOf
            )
          },
          finishPrecheck: async () => {
            this.precheckingRuns.delete(automation.id)
            await this.precheckRemovals.get(automation.id)
          },
          markDispatchResult: (result) => this.markDispatchResult(result),
          watchRun: (dispatched) => this.completionWatcher?.watch(dispatched)
        },
        automation,
        run,
        target
      )
    })
  }
}
