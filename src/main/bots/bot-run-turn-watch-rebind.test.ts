import { rmSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '#shared/agent-session/journal/agent-session-journal-item-key'
import { claudeTurnLifecycleIdentity } from '../claude/structured/turns/claude-turn-lifecycle-item'
import { holdBotTurnWatch, notifyBotTurnWatchRebind } from './bot-run-turn-watch-rebind'
import { CLAUDE_SESSION, NOW, openRunJournal } from './runs/bot-run-background-work.test-fixture'
import { watchBotTurnEnds, type BotTurnEnd } from './runs/bot-run-turn-watch'

const OLD = 'chat-old'
const NEW = 'chat-new'
const NOTHING_CARRIED = new Map<string, { from: string; to: string }>()

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))

/** Lets every read the watch has begun finish: the journals answer without timers. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** The prompt waited in the chat's queue before it went, so its send names its card. */
function sentFromQueue({ db }: ReturnType<typeof openRunJournal>, clientMessageId: string) {
  const { changes } = db
    .prepare(
      `UPDATE journal_submission_attempts
       SET payload_json=json_set(payload_json,'$.queuedMessageId',message_id) WHERE message_id=?`
    )
    .run(clientMessageId)
  expect(changes).toBe(1)
}

/** A run whose prompt went to the old chat, beside the chat of the agent it may be handed to. */
function runInOldChat() {
  let clock = NOW
  const open = (sessionId: string) => {
    const journal = openRunJournal(sessionId, 'claude', () => clock++)
    cleanups.push(() => {
      journal.db.close()
      rmSync(journal.dir, { recursive: true, force: true })
    })
    return journal
  }
  const chats = { [OLD]: open(OLD), [NEW]: open(NEW) }
  const listeners = new Map<string, (event: object) => void>()
  const subscribed: string[] = []
  const unsubscribed: string[] = []
  const host = {
    subscribeTurnCompletions: ({ id, emit }: { id: string; emit: (event: object) => void }) => {
      listeners.set(id, emit)
      return () => listeners.delete(id)
    },
    subscribe: async ({ sessionId }: { sessionId: string }) => {
      subscribed.push(sessionId)
      return () => unsubscribed.push(sessionId)
    },
    currentWork: async () => null,
    journalReads: async (sessionId: typeof OLD | typeof NEW) => chats[sessionId].reads
  }
  const turn = (sessionId: typeof OLD | typeof NEW, clientMessageId: string) => {
    const identity = claudeTurnLifecycleIdentity(CLAUDE_SESSION, `turn-${clientMessageId}`)
    const row = {
      kind: 'turn' as const,
      turnId: `turn-${clientMessageId}`,
      userItemId: agentJournalSubmissionKey(clientMessageId)
    }
    chats[sessionId].writeItem(identity, { ...row, state: 'running' })
    return (outcome: 'success' | 'failure', text: string) => {
      chats[sessionId].writeItem(
        { provider: 'claude', sessionId: CLAUDE_SESSION, uuid: `answer-${clientMessageId}` },
        { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text }] },
        { turnScope: { kind: 'turn', turnItemId: agentJournalItemKey(identity) } }
      )
      chats[sessionId].writeItem(identity, { ...row, state: 'completed', outcome })
      listeners.forEach((emit) => emit({ type: 'completion', completion: { sessionId } }))
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fake implements every host read the watch makes; its journal reads are the real ones
  const watch = watchBotTurnEnds(host as never)
  const send = chats[OLD].admitPrompt('run', 'Run weekly check', 'u-run')
  const reported = vi.fn<(end: BotTurnEnd | Error) => void>()
  void watch.next(send).then(reported, reported)
  return { chats, listeners, reported, send, subscribed, turn, unsubscribed, watch }
}

it('reports a carried prompt from the chat it moved to', async () => {
  const { chats, listeners, reported, send, subscribed, turn, unsubscribed } = runInOldChat()
  await settle()
  const copy = chats[NEW].admitPrompt('run', 'Run weekly check', 'u-copy')
  sentFromQueue(chats[NEW], 'run')
  const endCopy = turn(NEW, 'run')
  const carried = new Map([['run', { from: send.fingerprint, to: copy.fingerprint }]])
  notifyBotTurnWatchRebind(OLD, NEW, undefined, carried)
  await settle()
  turn(OLD, 'run')('failure', 'Limit reached')
  await settle()
  expect(reported).not.toHaveBeenCalled()

  endCopy('success', 'Weekly report: 3 fixes.')
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith({
    outcome: 'success',
    message: 'Weekly report: 3 fixes.'
  })
  expect(subscribed).toEqual([OLD, NEW])
  expect(unsubscribed).toEqual([OLD, NEW])
  expect(listeners.size).toBe(0)
})

it('never answers for a carried prompt that was edited before the move', async () => {
  const { chats, reported, turn } = runInOldChat()
  const copy = chats[NEW].admitPrompt('run', 'Run another check', 'u-copy')
  sentFromQueue(chats[NEW], 'run')
  turn(NEW, 'run')('success', 'Another report.')
  notifyBotTurnWatchRebind(
    OLD,
    NEW,
    undefined,
    new Map([['run', { from: 'edited', to: copy.fingerprint }]])
  )
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith({ unavailable: 'edited' })
})

it('follows a failed turn to the message that opened the new chat', async () => {
  const { chats, reported, turn } = runInOldChat()
  const endRun = turn(OLD, 'run')
  await settle()
  const release = holdBotTurnWatch(OLD)
  endRun('failure', 'Limit reached')
  await settle()
  expect(reported).not.toHaveBeenCalled()

  const opener = chats[NEW].admitPrompt('opener', 'Go on with the weekly check', 'u-opener')
  const endOpener = turn(NEW, 'opener')
  notifyBotTurnWatchRebind(OLD, NEW, opener, NOTHING_CARRIED)
  release()
  await settle()
  expect(reported).not.toHaveBeenCalled()

  endOpener('success', 'Weekly report: 3 fixes.')
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith({
    outcome: 'success',
    message: 'Weekly report: 3 fixes.'
  })
})

it('reports a turn that succeeded before the chat was handed over', async () => {
  const { chats, reported, turn } = runInOldChat()
  const endRun = turn(OLD, 'run')
  await settle()
  const opener = chats[NEW].admitPrompt('opener', 'Go on', 'u-opener')
  notifyBotTurnWatchRebind(OLD, NEW, opener, NOTHING_CARRIED)
  endRun('success', 'Weekly report: 3 fixes.')
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith({
    outcome: 'success',
    message: 'Weekly report: 3 fixes.'
  })
})

it('reports the failure once every hold ends without a handover', async () => {
  const { reported, turn } = runInOldChat()
  const releases = [holdBotTurnWatch(OLD), holdBotTurnWatch(OLD)]
  turn(OLD, 'run')('failure', 'Limit reached')
  await settle()
  releases[0]()
  await settle()
  expect(reported).not.toHaveBeenCalled()

  releases[1]()
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'failure', message: 'Limit reached' })
  )
})

it('ignores the handover of another chat', async () => {
  const { chats, reported, turn } = runInOldChat()
  const opener = chats[NEW].admitPrompt('opener', 'Go on', 'u-opener')
  notifyBotTurnWatchRebind('chat-other', NEW, opener, NOTHING_CARRIED)
  turn(OLD, 'run')('failure', 'Limit reached')
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ outcome: 'failure', message: 'Limit reached' })
  )
})

it('stops in the chat it was handed to', async () => {
  const { chats, listeners, reported, send, unsubscribed, watch } = runInOldChat()
  await settle()
  const copy = chats[NEW].admitPrompt('run', 'Run weekly check', 'u-copy')
  const carried = new Map([['run', { from: send.fingerprint, to: copy.fingerprint }]])
  notifyBotTurnWatchRebind(OLD, NEW, undefined, carried)
  await settle()
  expect(reported).not.toHaveBeenCalled()

  watch.dispose()
  await settle()
  expect(reported).toHaveBeenCalledExactlyOnceWith(expect.any(Error))
  expect(unsubscribed).toEqual([OLD, NEW])
  expect(listeners.size).toBe(0)
})
