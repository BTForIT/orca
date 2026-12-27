import { afterEach, expect, it, vi } from 'vitest'
import type { Bot } from '#shared/bot-types'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { createRuntimeBotUsageLimitFailover } from './bot-usage-limit-failover-runtime'
import { startBotSession } from './chats/bot-chat-session'
import { asRuntime, asStub } from './chats/bot-finished-chat-close.test-fixture'

vi.mock('./chats/bot-chat-session', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  startBotSession: vi.fn(async () => ({}))
}))

const ROOT = '11111111-1111-4111-8111-111111111111'
const CLEARED = '22222222-2222-4222-8222-222222222222'

afterEach(() => setStructuredAgentSessionHost(null))

it('hands a chat cleared with /clear to another agent for the person it started with', async () => {
  const bot = asStub<Bot>({
    id: 'bot-1',
    name: 'Ops Bot',
    folderWorkspaceId: 'folder-1',
    agent: 'claude',
    chatSessionId: null
  })
  const record = {
    provider: 'claude',
    options: { model: 'claude-sonnet-4-5' },
    lease: { runtimeFence: 1 },
    location: { workspaceId: folderWorkspaceKey('folder-1') }
  }
  const host = asStub<StructuredAgentSessionHost>({
    deps: {
      store: {
        getRecord: () => record,
        getConversation: () => record,
        latestClearedFrom: (id: string) => (id === CLEARED ? ROOT : null),
        isSessionInBackground: () => false,
        isSessionTabVisible: () => false
      }
    },
    currentWork: async () => null,
    journalReads: async () => ({ usageLimitCut: () => ({ turnItemId: 'turn', chain: 0 }) }),
    history: async () => ({ ok: false }),
    captureAgentStartDestination: async () => null,
    readUsageLimitContinue: async () => null
  })
  setStructuredAgentSessionHost(host)
  const db = new OrchestrationDb(':memory:')
  const failover = createRuntimeBotUsageLimitFailover(
    asRuntime({
      bots: { list: () => [bot], update: async () => bot },
      getOrchestrationDb: () => db,
      getExistingOrchestrationDb: () => db,
      requireStore: () => {
        throw new Error('no_store')
      },
      lookAround: { rebindSession: () => {} },
      notifyBotsChanged: () => {}
    })
  )
  try {
    const actsFor = [{ kind: 'owner' as const }]
    db.botConversationActsFor.recordBotConversationActsFor(ROOT, { actsFor })
    const result = await failover.failover.switchSessionManually({
      botId: bot.id,
      sessionId: CLEARED,
      turnItemId: 'turn',
      target: { agent: 'codex', model: 'gpt-5-codex' }
    })
    expect(result.switched).toBe(true)
    expect(vi.mocked(startBotSession).mock.calls.map(([, , input]) => input.actsFor)).toEqual([
      { actsFor }
    ])
  } finally {
    failover.dispose()
    db.close()
  }
})
