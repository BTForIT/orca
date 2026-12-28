import { coordinatorKeepOpenByDefault } from './worker-keep-open-default'
import { botOfSession } from '../../../../../../bots/chats/bot-session-tabs'
import { waitingForPriority } from '../../../../../orchestration/db/worker-dispatch/worker-awaiting-agent-stage'
import { startPriorityWorker, type QueuedLaunch } from './priority-worker-start'
import { workerJobPriority } from '../../../bots/items/worker-origin'
import { createLocalWorkerStartDispatch } from './local-worker-start-dispatch'
import { resolveLocalWorkerStartLaunch } from './launch/worker-opencode-model-preflight'
import { resolveDispatchCallerWorktreeId } from '../../orchestration-caller-workspace'
import {
  refuseUnmatchedWorkerSelector,
  workerStartTargetLabel
} from './worker-start-selector-refusal'
import { preflightWorkerLaunchMode } from './launch/worker-agent-host-preflight'
import { EXISTING_WORKTREE_SETUP, placeWorkerAgent } from './placement/worker-start-agent-placement'
import { resolveExistingWorkerWorkspace } from './placement/folder-worktree-placement'
import { resolveWorkerWorktreeCreationTarget } from './placement/worker-worktree-creation'
import type { LocalWorkerStartRequest } from './worker-start-input'
import {
  persistGatedSetupSpawnFailure,
  persistWorkerReadinessStage
} from './readiness/worker-setup-gate'
import { failWorkerStartWithReceipt } from './worker-start-receipt'
import {
  assertExplicitWorkerUsable,
  explicitWorkerWorkspace
} from './placement/explicit-worker-terminal-validation'
import { resolveDispatchAssigneeParty } from '../../../../../orchestration/addressing/orchestration-party'
import { chatAssigneeOf } from '../../chat-assignee-admission'
import { recordCreatedWorkerTerminalCustody } from './placement/created-worker-terminal-custody'
import {
  closeFailedSetupOnceRetryReady,
  releaseRetriedWorkerTerminal
} from '../release/retried-worker-terminal-release'
import { getWorkerTerminalAutoReleaseScheduler } from '../../../../../orchestration/terminal-authority/release/worker-terminal-auto-release-scheduler'
import { createWorkerTerminalBinder } from './placement/worker-placement-topology'
import {
  joinWorkerStartWarnings,
  reusedWorkerLaunchReceipt
} from './launch/worker-launch-preferences'
import { buildWorkerReadinessState } from './readiness/carried-worker-readiness'
import { deliverAndSettleWorkerStartReadiness } from './readiness/worker-start-readiness-settlement'
import { handOverWhenReady, wakeReusedSleptAgent } from './readiness/placed-worker-readiness'
import {
  prepareWorkerStartCard,
  recordWorkerStartOutcome
} from '../../../../../orchestration/workers/launch/worker-start-card'
import { rebindReusedStructuredWorker } from '../../structured-workers/orchestration-structured-worker-session'
import { placedWorkerParty } from '../follow-up/worker-follow-up-placement'

export async function startLocalWorker(args: LocalWorkerStartRequest): Promise<unknown> {
  const { runtime, db, coordinator, callerSession, orchestrationMutation, followUp } = args
  const recordStart = await prepareWorkerStartCard(runtime, callerSession)
  // `--terminal` names a party: a chat by its `/clear` root address, as its Dispatch does.
  const terminal = args.params.terminal && resolveDispatchAssigneeParty(args.params.terminal, db)
  const params = terminal ? { ...args.params, terminal: terminal.address } : args.params
  const chat = terminal ? chatAssigneeOf(terminal) : null
  const requestedWorktree =
    params.worktree ?? (await explicitWorkerWorkspace(runtime, db, terminal, params.origin))
  const createsWorktree = requestedWorktree === 'new-child' || requestedWorktree === 'new-top-level'
  const creationTargetFor = (callerWorktreeId: string) =>
    resolveWorkerWorktreeCreationTarget({
      catalog: runtime.parts.catalog,
      requestedWorktree,
      callerWorktreeId,
      ...params
    })
  const coordinatorWorktreeId = await refuseUnmatchedWorkerSelector(
    { flag: '--from', value: params.from },
    () => resolveDispatchCallerWorktreeId(runtime, params.from, callerSession)
  )
  const existingWorktree =
    requestedWorktree === 'current' ? `id:${coordinatorWorktreeId}` : requestedWorktree
  const targetLabel = workerStartTargetLabel({ ...args.params, createsWorktree, requestedWorktree })
  const resolvedLaunch = await resolveLocalWorkerStartLaunch({
    params,
    createsWorktree,
    existingWorktree,
    reopensTerminal: followUp?.reopensTerminal,
    targetLabel,
    runtime,
    resolveTarget: async () =>
      createsWorktree
        ? { repo: (await creationTargetFor(coordinatorWorktreeId)).repoSelector }
        : { worktree: existingWorktree }
  })
  const { agent } = resolvedLaunch
  const creationTarget = createsWorktree
    ? await creationTargetFor(coordinatorWorktreeId)
    : undefined
  let resolvedWorktree: { id: string; repoId: string } | undefined =
    await refuseUnmatchedWorkerSelector(targetLabel, () =>
      resolveExistingWorkerWorkspace(runtime, creationTarget, existingWorktree)
    )
  if (terminal) {
    await assertExplicitWorkerUsable({
      runtime,
      db,
      terminal,
      origin: params.origin,
      from: params.from,
      coordinator,
      resolvedWorktreeId: resolvedWorktree?.id
    })
  }
  const preflight = await preflightWorkerLaunchMode({
    ...args,
    params,
    agent,
    resolvedWorktree,
    creationTarget,
    chat,
    reopensTerminal: followUp?.reopensTerminal,
    resolvedLaunch
  })
  const { mode } = preflight
  const { warning: retryLaunchWarning } = preflight
  if (followUp?.retainedChat) {
    await runtime.ensureStructuredAgentSessionHost()
  }
  const launch = terminal
    ? {
        ...preflight.launch,
        receipt: reusedWorkerLaunchReceipt(runtime, preflight.launch.receipt, terminal)
      }
    : preflight.launch
  const origin =
    params.origin ??
    (!followUp && params.retryOf
      ? (db.dispatches.getDispatchContextById(params.retryOf)?.origin_ref ?? undefined)
      : undefined)
  const priority = followUp
    ? undefined
    : origin
      ? await workerJobPriority(runtime, { ...params, origin })
      : params.priority
  const effective = { ...params, origin, priority: priority === 'normal' ? undefined : priority }
  if (
    priority === 'low' &&
    !params.keepOpen &&
    callerSession?.kind !== 'peer' &&
    coordinatorKeepOpenByDefault(
      db,
      requestedWorktree,
      {
        orcaSessionId: coordinator?.orcaSessionId ?? null,
        creatorDispatchId: args.helperCreator?.id ?? null
      },
      (sessionId) => botOfSession(runtime.bots, sessionId) !== null
    )
  ) {
    effective.keepOpen = true
  }
  const plan: QueuedLaunch = {
    params: { ...effective, spec: undefined },
    requestedWorktree,
    creationTarget,
    resolvedWorktree,
    mode,
    parentPermission: args.parentPermission,
    agent,
    launch,
    retryLaunchWarning,
    since: Date.now()
  }
  const accepted = createLocalWorkerStartDispatch(args, {
    params: effective,
    queuedLaunch: priority === 'low' ? plan : undefined,
    requestedWorktree,
    createsWorktree,
    mode,
    resolvedWorktreeId: resolvedWorktree?.id,
    repoSelector: creationTarget?.repoSelector,
    agent,
    launchReceipt: launch.receipt
  })
  const launchAccepted = () =>
    launchAcceptedWorker(runtime, db, accepted, plan, recordStart, followUp, orchestrationMutation)
  return priority === 'low'
    ? startPriorityWorker(
        runtime,
        db,
        {
          dispatchId: accepted.started.dispatch.id,
          taskId: accepted.started.task.id,
          runId: accepted.run.id
        },
        plan,
        launchAccepted
      )
    : launchAccepted()
}

type AcceptedWorker = ReturnType<typeof createLocalWorkerStartDispatch>

export async function launchAcceptedWorker(
  runtime: LocalWorkerStartRequest['runtime'],
  db: LocalWorkerStartRequest['db'],
  { run, started, retained, effects }: AcceptedWorker,
  plan: QueuedLaunch,
  recordStart: Awaited<ReturnType<typeof prepareWorkerStartCard>>,
  followUp?: LocalWorkerStartRequest['followUp'],
  orchestrationMutation?: LocalWorkerStartRequest['orchestrationMutation']
): Promise<unknown> {
  const { requestedWorktree, creationTarget, resolvedWorktree, agent, launch, retryLaunchWarning } =
    plan
  let { mode } = plan
  const params = { ...plan.params, spec: started.task.spec }
  const terminal = params.terminal && resolveDispatchAssigneeParty(params.terminal, db)
  const chat = terminal ? chatAssigneeOf(terminal) : null
  if (waitingForPriority(started.worker)) {
    const placed = db.lifecycle.transitionLifecycle({
      entity: 'worker',
      id: started.dispatch.id,
      from: 'starting',
      fromWorkerStage: 'priority_admitted',
      to: 'starting',
      projection: {
        stage: 'priority_placing'
      }
    })
    if (!placed.changed) {
      return
    }
    db.workerDockSources?.changedDispatch(started.dispatch.id)
  }
  releaseRetriedWorkerTerminal(runtime, db, params)
  if (params.terminal) {
    getWorkerTerminalAutoReleaseScheduler(runtime).holdForStart(
      started.dispatch.id,
      runtime.getTerminalPaneKey(params.terminal)
    )
  }
  const task = started.task
  let terminalHandle = params.terminal
  let placed: Awaited<ReturnType<typeof placeWorkerAgent>> | undefined
  let failedStage = 'terminal_create'
  const onStage = (stage: string) => void (failedStage = stage)
  let result: unknown
  const failStart = (error: unknown, stage = failedStage): Promise<unknown> =>
    failWorkerStartWithReceipt({
      runtime,
      structuredSession: placed?.structuredSession ?? null,
      db,
      runId: run.id,
      taskId: task.id,
      dispatchId: started.dispatch.id,
      failedStage: stage,
      error,
      setup: placed?.setupReceipt ?? EXISTING_WORKTREE_SETUP,
      launch: placed?.launch ?? launch.receipt,
      mode,
      warning: joinWorkerStartWarnings(retryLaunchWarning, placed?.warning)
    })
  const recordOutcome = (outcome: unknown): void => {
    closeFailedSetupOnceRetryReady(runtime, db, params.retryOf, outcome)
    recordWorkerStartOutcome(recordStart, outcome, {
      reusedTerminal: Boolean(params.terminal),
      dispatchId: started.dispatch.id,
      taskId: task.id,
      workerAddress: terminalHandle,
      task: task.spec,
      agent: agent ?? null,
      followUp: followUp && { of: followUp.of, reopened: Boolean(placed?.reopened) }
    })
  }
  try {
    placed = await placeWorkerAgent({
      runtime,
      db,
      dispatchId: started.dispatch.id,
      taskId: task.id,
      terminalTitle: task.display_name || `worker-${task.id}`,
      params,
      requestedWorktree,
      creationTarget,
      orchestrationRunId: run.id,
      resolvedWorktree,
      mode,
      parentPermission: plan.parentPermission,
      agent,
      launch,
      effects,
      onStage,
      followUp:
        retained && followUp && !terminal ? { ...followUp, reopen: retained.publish } : followUp
    })
    // New worktrees resolve host support after creation, so the final mode receipt may differ from preflight.
    mode = placed.mode
    terminalHandle = placed.terminalHandle
    const { structuredSession, setupReceipt, worktree } = placed
    const { workerChat, external, created, authority } = placedWorkerParty(placed, chat, terminal)
    const setupStage = {
      db,
      dispatchId: started.dispatch.id,
      worktreeId: worktree.id,
      terminalHandle,
      setup: setupReceipt,
      effects
    }
    recordCreatedWorkerTerminalCustody(runtime, setupStage, created && !structuredSession)
    if (persistGatedSetupSpawnFailure(setupStage)) {
      failedStage = 'setup_start'
      throw new Error('Setup terminal failed to start before the gated agent launch.')
    }
    if (!retained) {
      persistWorkerReadinessStage(setupStage)
    }

    const launchedAt = Date.now()
    failedStage = 'agent_readiness'
    // A structured worker's setup gate and its preamble's wait share one deadline: the timeout.
    const timeoutMs = params.timeoutMs ?? 60_000
    const readinessDeadline = Date.now() + timeoutMs
    const { requestId, readiness, carriedDelivery } = buildWorkerReadinessState({
      input: runtime.parts.input,
      setupStage,
      agent,
      reusesTerminal: Boolean(params.terminal),
      placed,
      requestId: orchestrationMutation?.requestId ?? started.dispatch.id
    })
    const slept = await wakeReusedSleptAgent(runtime, placed, workerChat, timeoutMs)
    // Fixed now: the hand-over may run later, from the background wait.
    const [placement, handle] = [placed, terminalHandle]
    const reusedProcess =
      readiness.reusesTerminal && !workerChat
        ? runtime.parts.input.getTerminalPromptRequestBinding(handle)
        : undefined
    const warning = joinWorkerStartWarnings(retryLaunchWarning, placement.warning)
    const awaitingReceipt = { runId: run.id, taskId: task.id, launch: placed.launch, mode, warning }
    const bind = createWorkerTerminalBinder({
      runtime,
      setupStage,
      authority,
      external,
      sleptProcessIncarnation: slept?.processIncarnation,
      retained,
      reusedProcess
    })
    let retain = params.keepOpen && !external && waitingForPriority(started.worker)
    const bindTerminal = () => {
      bind()
      if (retain) {
        retain = false
        db.terminalArchives.retainWorkerTerminalResource(started.dispatch.id)
      }
    }
    if (placement.startupPromptCarried) {
      bindTerminal()
    }
    const handOver = async (deliveryDeadline = readinessDeadline): Promise<unknown> => {
      if (!reusedProcess) {
        bindTerminal()
      }
      if (workerChat) {
        rebindReusedStructuredWorker(handle, db)
      }
      return deliverAndSettleWorkerStartReadiness({
        runtime,
        db,
        run,
        task: placement.extraSpec
          ? { ...task, spec: `${task.spec}\n\n${placement.extraSpec}` }
          : task,
        dispatchId: started.dispatch.id,
        dispatchDepth: started.dispatch.depth,
        structuredSession,
        terminalHandle: handle,
        coordinatorHandle: params.from,
        devMode: params.devMode,
        requestId,
        agent: agent ?? null,
        launchedAgent: external || workerChat ? null : (agent ?? null),
        reusedProcess,
        bindReusedTerminal: reusedProcess && bindTerminal,
        wokenAgent: slept?.agent,
        ...carriedDelivery(),
        setupReceipt,
        launchReceipt: placement.launch,
        mode,
        timeoutMs,
        readinessDeadline: deliveryDeadline,
        effects,
        terminalRevealWarning: warning,
        onStage
      })
    }
    result = await handOverWhenReady({
      runtime,
      structuredSession,
      workerChat: Boolean(workerChat),
      inStartupTerminal: Boolean(placement.inStartupTerminal),
      setupStage,
      readiness,
      reusedProcess,
      timeoutMs,
      readinessDeadline,
      launchedAt,
      receipt: awaitingReceipt,
      onSetupFailed: () => onStage('setup_wait'),
      handOver,
      bindTerminal,
      onHandedOver: recordOutcome,
      fail: failStart
    })
  } catch (error) {
    result = await failStart(error)
  }
  recordOutcome(result)
  return result
}
