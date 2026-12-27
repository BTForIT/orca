// What the end of a bot's turn means for its backup models: a switch settles, or the usage limit starts one.
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { TurnEndedVerdict } from '../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { holdBotTurnWatch } from './bot-run-turn-watch-rebind'
import { runtimeBotBackupFailover } from './bot-usage-limit-failover-runtime'

export function noteBotBackupTurnEnded(
  runtime: OrcaRuntimeService,
  sessionId: string,
  ended?: TurnEndedVerdict
): void {
  if (ended?.outcome === 'success') {
    void runtimeBotBackupFailover(runtime)
      .failover.onTurnSucceeded(sessionId)
      .catch(() => {})
  } else if (ended?.outcome === 'cancellation') {
    void runtimeBotBackupFailover(runtime)
      .failover.onTurnInterrupted(sessionId)
      .catch(() => {})
  } else if (ended?.outcome === 'failure') {
    const host = getStructuredAgentSessionHost()
    if (host) {
      const releaseWatch = holdBotTurnWatch(sessionId)
      void host
        .journalReads(sessionId)
        .then((reads) => reads.usageLimitCut())
        .then(async (cut) => {
          const failover = runtimeBotBackupFailover(runtime).failover
          if (
            !(await failover.onTurnInterrupted(sessionId)) &&
            cut &&
            !cut.signedOut &&
            !cut.switchOnly &&
            runtime.requireStore().getSettings().automaticAccountSwitching !== true
          ) {
            await failover.onUsageLimitCut(sessionId, cut)
          }
        })
        .catch(() => {})
        .finally(releaseWatch)
    }
  }
}
