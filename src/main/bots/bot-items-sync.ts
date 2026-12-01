// A bot's explicitly delegated external item sync. Grant, owner, version and comment identity
// are checked in the same transaction as the ordinary item edits and journal.
import { BotItemError } from './bot-item-error'
import { BotItemsEdits, assertBotItemSetInput, assertBotItemVersion } from './bot-items-edits'
import {
  assertBotItemText,
  linkWords,
  type BotItemLinkInput,
  type BotItemBotActor,
  type BotItemIntegrationActor,
  type BotItemSyncInput,
  type BotItemWriteOutcome
} from './bot-items-input'

/** A link grant names an HTTPS origin, never a path, credential or arbitrary link type. */
function integrationOrigin(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new BotItemError('invalid_argument', 'The link grant needs an HTTPS source origin.')
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new BotItemError(
      'invalid_argument',
      'The link grant needs an HTTPS origin without credentials, path, query or fragment.'
    )
  }
  return url.origin
}

function sourceLink(value: string, origin: unknown): BotItemLinkInput {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new BotItemError('invalid_argument', 'The integration link needs an HTTPS URL.')
  }
  if (
    typeof origin !== 'string' ||
    url.origin !== origin ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password
  ) {
    throw new BotItemError('not_owner', 'This integration has no link grant for this URL origin.')
  }
  return { kind: 'url', ref: url.href }
}

export class BotItemsSync extends BotItemsEdits {
  /** Only the host-verified bot chat invokes this. Store IDs, not pairing tokens or secrets. */
  syncGrant(
    actor: BotItemBotActor,
    source: string,
    deviceId: string,
    enabled: boolean,
    linkOrigin?: string
  ): string | null {
    const origin = linkOrigin === undefined ? null : integrationOrigin(linkOrigin)
    this.transaction(() => {
      const current = this.db
        .prepare(
          'SELECT device_id, link_origin FROM item_sync_grants WHERE bot_id = ? AND source = ?'
        )
        .get(actor.botId, source)
      if (
        current &&
        (current.device_id !== deviceId || (enabled && current.link_origin !== origin))
      ) {
        throw new BotItemError(
          'not_owner',
          'This source has another grant. Revoke it before changing the device or link origin.'
        )
      }
      if (enabled) {
        this.db
          .prepare(
            `INSERT INTO item_sync_grants(bot_id, source, device_id, granted_chat_id, granted_at, link_origin)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bot_id, source) DO NOTHING`
          )
          .run(actor.botId, source, deviceId, actor.chatId, Date.now(), origin)
      } else {
        this.db
          .prepare('DELETE FROM item_sync_grants WHERE bot_id = ? AND source = ? AND device_id = ?')
          .run(actor.botId, source, deviceId)
      }
    })
    return enabled ? origin : null
  }

  sync(
    uid: string,
    changes: BotItemSyncInput,
    principal: BotItemIntegrationActor['integration'],
    now = Date.now()
  ): BotItemWriteOutcome {
    const { expectedVersion, title, status, note, reason, comment, linkUrl } = changes
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new BotItemError('invalid_argument', 'An integration must supply the item version.')
    }
    if (status === 'needs_you') {
      throw new BotItemError('invalid_argument', 'Only the bot chat asks its owner.')
    }
    const fields = { expectedVersion, title, status, note, reason }
    if (
      linkUrl !== undefined &&
      [title, status, note, reason, comment].some((value) => value !== undefined)
    ) {
      throw new BotItemError(
        'invalid_argument',
        'An integration URL attach is a separate conditional write.'
      )
    }
    assertBotItemSetInput(fields)
    if (comment) {
      assertBotItemText('text', comment.text)
      if (!comment.text.trim() || !comment.id.trim()) {
        throw new BotItemError('invalid_argument', 'A synced comment needs a source ID and text.')
      }
    }
    return this.transaction(() => {
      const { botId, source, deviceId } = principal
      const grant = this.db
        .prepare(
          'SELECT link_origin FROM item_sync_grants WHERE bot_id = ? AND source = ? AND device_id = ?'
        )
        .get(botId, source, deviceId)
      if (!grant) {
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
      if (linkUrl !== undefined) {
        this.requireOwnerWrite(item, actor)
        const link = sourceLink(linkUrl, grant.link_origin)
        if (
          this.links(uid).some(
            (existing) => existing.kind === link.kind && existing.ref === link.ref
          )
        ) {
          return { uid, eventId: null, unchanged: true }
        }
        const eventId = this.appendEvent(
          uid,
          'linked',
          actor,
          { links: [linkWords(link)] },
          true,
          now
        )
        this.insertLinks(uid, [link], eventId)
        return { uid, eventId }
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
