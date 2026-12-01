// A bot's explicitly delegated external item sync. Grant, owner, version and comment identity
// are checked in the same transaction as the ordinary item edits and journal.
import { BotItemError } from './bot-item-error'
import { BotItemsEdits, assertBotItemSetInput, assertBotItemVersion } from './bot-items-edits'
import {
  assertBotItemText,
  type BotItemBotActor,
  type BotItemIntegrationActor,
  type BotItemSyncInput,
  type BotItemWriteOutcome
} from './bot-items-input'

export class BotItemsSync extends BotItemsEdits {
  /** Only the host-verified bot chat invokes this. Store IDs, not pairing tokens or secrets. */
  syncGrant(actor: BotItemBotActor, source: string, deviceId: string, enabled: boolean): void {
    this.transaction(() => {
      const current = this.db
        .prepare('SELECT device_id FROM item_sync_grants WHERE bot_id = ? AND source = ?')
        .get(actor.botId, source)
      if (current && current.device_id !== deviceId) {
        throw new BotItemError(
          'not_owner',
          'This source has another grant. Revoke its device first.'
        )
      }
      if (enabled) {
        this.db
          .prepare(
            `INSERT INTO item_sync_grants(bot_id, source, device_id, granted_chat_id, granted_at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(bot_id, source) DO NOTHING`
          )
          .run(actor.botId, source, deviceId, actor.chatId, Date.now())
      } else {
        this.db
          .prepare('DELETE FROM item_sync_grants WHERE bot_id = ? AND source = ? AND device_id = ?')
          .run(actor.botId, source, deviceId)
      }
    })
  }

  sync(
    uid: string,
    changes: BotItemSyncInput,
    principal: BotItemIntegrationActor['integration'],
    now = Date.now()
  ): BotItemWriteOutcome {
    const { expectedVersion, title, status, note, reason, comment } = changes
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new BotItemError('invalid_argument', 'An integration must supply the item version.')
    }
    if (status === 'needs_you') {
      throw new BotItemError('invalid_argument', 'Only the bot chat asks its owner.')
    }
    const fields = { expectedVersion, title, status, note, reason }
    assertBotItemSetInput(fields)
    if (comment) {
      assertBotItemText('text', comment.text)
      if (!comment.text.trim() || !comment.id.trim()) {
        throw new BotItemError('invalid_argument', 'A synced comment needs a source ID and text.')
      }
    }
    return this.transaction(() => {
      const { botId, source, deviceId } = principal
      if (
        !this.db
          .prepare(
            'SELECT 1 FROM item_sync_grants WHERE bot_id = ? AND source = ? AND device_id = ?'
          )
          .get(botId, source, deviceId)
      ) {
        throw new BotItemError(
          'not_owner',
          'This device has no item sync grant for this bot and source.'
        )
      }
      const item = this.requireItem(uid)
      if (item.ownerBotId !== botId) {
        throw new BotItemError('not_owner', 'This item belongs to another bot.')
      }
      assertBotItemVersion(item, expectedVersion)
      const actor: BotItemIntegrationActor = {
        kind: 'orca',
        why: 'item-sync',
        integration: principal
      }
      const prior =
        comment &&
        this.db
          .prepare(
            `SELECT json_extract(data, '$.text') AS text FROM item_events
         WHERE item_uid = ? AND kind = 'commented'
           AND json_extract(actor, '$.integration.source') = ?
           AND json_extract(data, '$.externalCommentId') = ?`
          )
          .get(uid, source, comment.id)
      if (prior && prior.text !== comment?.text) {
        throw new BotItemError(
          'invalid_argument',
          'This source comment ID already names a different comment.'
        )
      }
      const fresh = prior ? undefined : comment
      if (title === undefined && status === undefined) {
        // Like native comment, a conditional comment can go on a closed item without reopening it.
        if (!fresh) {
          return { uid, eventId: null, unchanged: true }
        }
        const eventId = this.appendEvent(
          uid,
          'commented',
          actor,
          { text: fresh.text, externalCommentId: fresh.id },
          true,
          now
        )
        return { uid, eventId }
      }
      return this.applySet(uid, { ...fields, comment: fresh?.text }, actor, now, fresh?.id)
    })
  }
}
