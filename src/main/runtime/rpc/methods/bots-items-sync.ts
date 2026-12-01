import { botItemEventId } from '../../../../shared/bots/bot-items'
import {
  BotItemsIntegrationGrant,
  BotItemsSync
} from '../../../../shared/rpc-contract/bots-items-params'
import { BotItemError } from '../../../bots/bot-item-error'
import { defineMethod, type RpcContext } from '../core'
import { writerOf } from './bots-items-write-support'
import { botItemsForClient } from './bots-items-waiting-compat'

/** The rail must hold its own authenticated runtime pairing. Neither a local terminal nor a phone
 * can nominate a device or pretend to be the bot. The store checks its explicit grant atomically. */
export function itemSyncDevice(
  context: Pick<RpcContext, 'caller' | 'callerScope' | 'pairedDeviceId' | 'plugin'>
): string {
  if (
    context.plugin ||
    context.callerScope?.kind !== 'runtime-paired' ||
    context.caller?.kind !== 'paired-device' ||
    context.caller.agent === true ||
    context.caller.deviceId !== context.pairedDeviceId ||
    !context.pairedDeviceId
  ) {
    throw new BotItemError(
      'not_owner',
      'Item sync requires an authenticated, explicitly granted integration device.'
    )
  }
  return context.pairedDeviceId
}

export const BOT_ITEM_SYNC_METHODS = [
  defineMethod({
    name: 'bots.items.integration.grant',
    permission: 'workspace',
    params: BotItemsIntegrationGrant,
    handler: async (params, context) => {
      const writer = writerOf(params, context)
      const linkOrigin = await context.runtime.botItems
        .store()
        .syncGrant(writer.actor, params.source, params.deviceId, params.enabled, params.linkOrigin)
      return {
        botId: writer.bot.id,
        source: params.source,
        deviceId: params.deviceId,
        enabled: params.enabled,
        linkOrigin
      }
    }
  }),
  defineMethod({
    name: 'bots.items.sync',
    permission: 'workspace',
    params: BotItemsSync,
    handler: async (params, context) => {
      const deviceId = itemSyncDevice(context)
      const { runtime } = context
      runtime.bots.assertEnabled()
      const { botId, source, uid, ...changes } = params
      if (!runtime.bots.list().some((bot) => bot.id === botId)) {
        throw new BotItemError('not_owner', 'No such integration bot.')
      }
      const store = runtime.botItems.store()
      const outcome = await store.sync(uid, changes, { botId, source, deviceId })
      const record = await store.get(uid)
      if (!record) {
        throw new BotItemError('not_found', 'The item is gone.')
      }
      runtime.botItems.changed([record])
      const [view] = await runtime.botItems.views([record])
      const [item] = botItemsForClient([view!], context)
      // The journal already owes the item's chat a mail. No chat note or owner action is invented.
      void runtime.botItems
        .sendOwedMail()
        .catch((error: unknown) =>
          console.warn('[bots] items: mailing an integration change failed', error)
        )
      return {
        item,
        eventId: outcome.eventId === null ? null : botItemEventId(outcome.eventId),
        unchanged: outcome.unchanged
      }
    }
  })
] as const
