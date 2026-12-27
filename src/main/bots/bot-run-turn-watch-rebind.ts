// Cross-agent handoffs of a bot run's chat: a run's watch follows its chat to the session it moved to.
import type { BotCarriedMessage } from './chats/bot-chat-queued-carry'
import type { BotRunSend, BotTurnEnd, BotTurnWatch } from './runs/bot-run-turn-watch'

type SessionRebindListener = (
  fromSessionId: string,
  toSessionId: string,
  handoffSend: BotRunSend | undefined,
  carried: ReadonlyMap<string, BotCarriedMessage>
) => void
const rebindListeners = new Set<SessionRebindListener>()
const handoffsInFlight = new Map<string, Set<Promise<void>>>()

export function holdBotTurnWatch(sessionId: string): () => void {
  const holds = handoffsInFlight.get(sessionId) ?? new Set<Promise<void>>()
  const hold = Promise.withResolvers<void>()
  holds.add(hold.promise)
  handoffsInFlight.set(sessionId, holds)
  return () => {
    holds.delete(hold.promise)
    if (holds.size === 0) {
      handoffsInFlight.delete(sessionId)
    }
    hold.resolve()
  }
}

/** Waits while a handoff of this chat is being decided; true when it did, as the turn read before
 *  that may no longer be the run's. */
export async function heldForHandoff(sessionId: string): Promise<boolean> {
  const holds = handoffsInFlight.get(sessionId)
  if (!holds) {
    return false
  }
  await Promise.all(holds)
  return true
}

/** Notifies active bot run watches that `fromSessionId` handed off cross-agent to `toSessionId`. */
export function notifyBotTurnWatchRebind(
  fromSessionId: string,
  toSessionId: string,
  handoffSend: BotRunSend | undefined,
  carried: ReadonlyMap<string, BotCarriedMessage>
): void {
  rebindListeners.forEach((listener) => listener(fromSessionId, toSessionId, handoffSend, carried))
}

/** Restarts the watch in the chat that now holds the run: with its carried prompt, or, once its own
 *  turn failed, with the message that opened the new chat. */
export function followHandoffs(start: () => BotTurnWatch): BotTurnWatch {
  let watch = start()
  let forget = (): void => {}
  return {
    dispose: () => {
      forget()
      watch.dispose()
    },
    next: (initialSend) => {
      let current = initialSend
      let handoffOpener: BotRunSend | undefined
      const done = Promise.withResolvers<BotTurnEnd>()
      const observe = (observed: BotTurnWatch): void => {
        void observed.next(current).then(
          (end) => {
            // A handoff replaced the watch while this end was read.
            if (observed !== watch) {
              return
            }
            if ('outcome' in end && end.outcome === 'failure' && handoffOpener) {
              const opener = handoffOpener
              handoffOpener = undefined
              follow(opener)
              return
            }
            forget()
            done.resolve(end)
          },
          (error: unknown) => {
            if (observed === watch) {
              forget()
              done.reject(error)
            }
          }
        )
      }
      const follow = (send: BotRunSend): void => {
        current = send
        watch.dispose()
        watch = start()
        observe(watch)
      }
      const onRebind: SessionRebindListener = (fromSessionId, toSessionId, opener, carried) => {
        if (current.sessionId !== fromSessionId) {
          return
        }
        const moved = carried.get(current.clientMessageId)
        if (!moved) {
          handoffOpener = opener
          return
        }
        follow({
          ...current,
          sessionId: toSessionId,
          fingerprint: moved.from === current.fingerprint ? moved.to : current.fingerprint
        })
      }
      forget = () => rebindListeners.delete(onRebind)
      // Registered before the first read, so an intervening handoff is never missed.
      rebindListeners.add(onRebind)
      observe(watch)
      return done.promise
    }
  }
}
