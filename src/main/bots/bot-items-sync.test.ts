import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BotItemsStore } from './bot-items-store'
import SyncDatabase from '../sqlite/sync-database'
import { BOT_ITEMS_MIGRATIONS, migrateBotItems } from './bot-items-schema'

const BOT = { kind: 'bot', botId: 'bot-one', chatId: 'chat-one' } as const
const OTHER = { kind: 'bot', botId: 'bot-two', chatId: 'chat-two' } as const
const PRINCIPAL = { botId: BOT.botId, source: 'external-tasks', deviceId: 'device-one' }
const COMMENT = { id: 'external-comment-123', text: 'The external commitment changed.' }

it('migrates an existing item database with no default grant', () => {
  const db = new SyncDatabase(':memory:')
  for (const [step, sql] of BOT_ITEMS_MIGRATIONS.slice(0, -2).entries()) {
    db.exec(sql)
    db.exec(`PRAGMA user_version = ${step + 1}`)
  }
  expect(migrateBotItems(db)).toBe(true)
  const store = new BotItemsStore(db, false)
  try {
    const uid = store.add(
      {
        ownerBotId: BOT.botId,
        chatId: BOT.chatId,
        source: { kind: 'chat', title: null },
        title: 'Existing items',
        status: 'working',
        links: []
      },
      BOT
    ).uid
    expect(() => store.sync(uid, { expectedVersion: 1, title: 'No grant' }, PRINCIPAL)).toThrow(
      expect.objectContaining({ code: 'not_owner' })
    )
  } finally {
    store.dispose()
  }
})

describe('conditional item synchronization', () => {
  let store: BotItemsStore
  let uid: string
  let otherUid: string

  function add(actor: typeof BOT | typeof OTHER) {
    return store.add(
      {
        ownerBotId: actor.botId,
        chatId: actor.chatId,
        source: { kind: 'chat', title: null },
        title: 'Before',
        status: 'working',
        links: []
      },
      actor
    ).uid
  }

  beforeEach(() => {
    store = BotItemsStore.open(':memory:')
    uid = add(BOT)
    otherUid = add(OTHER)
  })
  afterEach(() => store.dispose())

  const error = (code: string) => expect.objectContaining({ code })

  it('refuses an absent grant, wrong source, device or bot without writing or mailing', () => {
    const changes = { expectedVersion: store.get(uid)!.version, title: 'After' }
    const before = store.showRows(uid, 0, 100)
    const otherBefore = store.showRows(otherUid, 0, 100)
    const mail = store.owedMail(0)
    expect(() => store.sync(uid, changes, PRINCIPAL)).toThrow(error('not_owner'))
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    expect(() => store.sync(uid, changes, { ...PRINCIPAL, source: 'wrong-source' })).toThrow(
      error('not_owner')
    )
    expect(() => store.sync(uid, changes, { ...PRINCIPAL, deviceId: 'wrong-device' })).toThrow(
      error('not_owner')
    )
    expect(() => store.sync(otherUid, changes, PRINCIPAL)).toThrow(error('not_owner'))
    expect(() => store.sync(uid, changes, { ...PRINCIPAL, botId: OTHER.botId })).toThrow(
      error('not_owner')
    )
    store.syncGrant(OTHER, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    expect(() => store.sync(uid, changes, { ...PRINCIPAL, botId: OTHER.botId })).toThrow(
      error('not_owner')
    )
    expect(store.showRows(uid, 0, 100)).toEqual(before)
    expect(store.showRows(otherUid, 0, 100)).toEqual(otherBefore)
    expect(store.owedMail(0)).toEqual(mail)
  })

  it('commits title, status and sourced comment atomically under native actor and mail', () => {
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    const expectedVersion = store.get(uid)!.version
    store.sync(
      uid,
      { expectedVersion, title: 'After', status: 'done', comment: COMMENT },
      PRINCIPAL
    )
    expect(store.get(uid)).toMatchObject({ title: 'After', status: 'done' })
    const events = store.events(uid, 0, 100)
    expect(events.slice(1).map((event) => event.kind)).toEqual(['edited', 'commented', 'status'])
    expect(events.slice(1).map((event) => event.actor)).toEqual(
      Array.from({ length: 3 }, () => ({
        kind: 'orca',
        why: 'item-sync',
        integration: PRINCIPAL
      }))
    )
    expect(events[2]?.data).toMatchObject({ text: COMMENT.text, externalCommentId: COMMENT.id })
    const mail = store.owedMail(0)
    expect(mail.mails).toMatchObject([{ chatId: BOT.chatId, changes: [{}, {}, {}] }])
    expect(() => store.sync(uid, { expectedVersion, comment: COMMENT }, PRINCIPAL)).toThrow(
      error('item_changed')
    )
    expect(store.events(uid, 0, 100)).toEqual(events)
    expect(store.owedMail(0)).toEqual(mail)
    const currentVersion = store.get(uid)!.version
    expect(
      store.sync(uid, { expectedVersion: currentVersion, comment: COMMENT }, PRINCIPAL)
    ).toMatchObject({ unchanged: true, eventId: null })
    expect(() =>
      store.sync(
        uid,
        { expectedVersion: currentVersion, comment: { ...COMMENT, text: 'Different' } },
        PRINCIPAL
      )
    ).toThrow(error('invalid_argument'))
    expect(store.events(uid, 0, 100)).toEqual(events)
  })

  it('revocation is exact and immediate, and an old version never writes', () => {
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    expect(() => store.syncGrant(BOT, PRINCIPAL.source, 'different-device', false)).toThrow(
      error('not_owner')
    )
    expect(() => store.syncGrant(BOT, PRINCIPAL.source, 'different-device', true)).toThrow(
      error('not_owner')
    )
    const expectedVersion = store.get(uid)!.version
    store.set(uid, { title: 'Bot edit' }, BOT)
    expect(() => store.sync(uid, { expectedVersion, title: 'Old edit' }, PRINCIPAL)).toThrow(
      error('item_changed')
    )
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, false)
    expect(() =>
      store.sync(
        uid,
        { expectedVersion: store.get(uid)!.version, title: 'After revoke' },
        PRINCIPAL
      )
    ).toThrow(error('not_owner'))
    expect(store.get(uid)!.title).toBe('Bot edit')
  })

  it('comments without clearing owner questions or reopening a closed item', () => {
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    store.set(uid, { status: 'needs_you', comment: 'Which design?' }, BOT)
    const question = store.get(uid)!.questionEvent
    store.sync(uid, { expectedVersion: store.get(uid)!.version, comment: COMMENT }, PRINCIPAL)
    expect(store.get(uid)).toMatchObject({ status: 'needs_you', questionEvent: question })
    store.set(uid, { status: 'done' }, BOT)
    store.sync(
      uid,
      {
        expectedVersion: store.get(uid)!.version,
        comment: { id: 'next-comment', text: 'Closed note' }
      },
      PRINCIPAL
    )
    expect(store.get(uid)!.status).toBe('done')
    expect(() =>
      store.sync(uid, { expectedVersion: store.get(uid)!.version, title: 'Closed edit' }, PRINCIPAL)
    ).toThrow(error('item_closed'))
  })

  it('cannot reopen an item canceled by its owner', () => {
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    store.ownerStatus({ uids: [uid], to: 'canceled' }, { kind: 'owner' })
    const before = store.showRows(uid, 0, 100)
    const mail = store.owedMail(0)
    expect(() =>
      store.sync(uid, { expectedVersion: store.get(uid)!.version, status: 'working' }, PRINCIPAL)
    ).toThrow(error('item_closed'))
    expect(store.showRows(uid, 0, 100)).toEqual(before)
    expect(store.owedMail(0)).toEqual(mail)
  })

  it('grants only conditional source-origin HTTPS URL links and writes the native link event once', () => {
    const linkUrl = 'https://tasks.example.test/?task=external-task'
    const expectedVersion = store.get(uid)!.version
    const before = store.showRows(uid, 0, 100)
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true)
    expect(() => store.sync(uid, { expectedVersion, linkUrl }, PRINCIPAL)).toThrow(
      error('not_owner')
    )
    expect(() =>
      store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true, 'https://tasks.example.test')
    ).toThrow(error('not_owner'))
    store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, false)
    expect(() =>
      store.syncGrant(
        BOT,
        PRINCIPAL.source,
        PRINCIPAL.deviceId,
        true,
        'https://tasks.example.test/path'
      )
    ).toThrow(error('invalid_argument'))
    expect(
      store.syncGrant(BOT, PRINCIPAL.source, PRINCIPAL.deviceId, true, 'https://tasks.example.test')
    ).toBe('https://tasks.example.test')
    for (const wrong of [
      'http://tasks.example.test/?task=external-task',
      'https://other.example.test/',
      'https://user@tasks.example.test/',
      'file:///tmp/item',
      'dispatch:ctx_test'
    ]) {
      expect(() => store.sync(uid, { expectedVersion, linkUrl: wrong }, PRINCIPAL)).toThrow(
        error('not_owner')
      )
    }
    expect(() => store.sync(uid, { expectedVersion, linkUrl, title: 'Mixed' }, PRINCIPAL)).toThrow(
      error('invalid_argument')
    )
    expect(() => store.sync(otherUid, { expectedVersion, linkUrl }, PRINCIPAL)).toThrow(
      error('not_owner')
    )
    expect(store.showRows(uid, 0, 100)).toEqual(before)
    expect(store.links(uid)).toEqual([])
    const mailBefore = store.owedMail(0)
    const outcome = store.sync(uid, { expectedVersion, linkUrl }, PRINCIPAL)
    expect(store.links(uid)).toMatchObject([{ kind: 'url', ref: linkUrl }])
    expect(store.events(uid, outcome.eventId! - 1, 1)[0]).toMatchObject({
      kind: 'linked',
      actor: { kind: 'orca', why: 'item-sync', integration: PRINCIPAL },
      data: { links: [`url:${linkUrl}`] }
    })
    expect(store.owedMail(mailBefore.through ?? 0).mails).toMatchObject([
      { chatId: BOT.chatId, changes: [{}] }
    ])
    expect(() => store.sync(uid, { expectedVersion, linkUrl }, PRINCIPAL)).toThrow(
      error('item_changed')
    )
    expect(
      store.sync(uid, { expectedVersion: store.get(uid)!.version, linkUrl }, PRINCIPAL)
    ).toMatchObject({ unchanged: true, eventId: null })
    store.set(uid, { status: 'done' }, BOT)
    expect(() =>
      store.sync(
        uid,
        {
          expectedVersion: store.get(uid)!.version,
          linkUrl: 'https://tasks.example.test/?task=another'
        },
        PRINCIPAL
      )
    ).toThrow(error('item_closed'))
  })
})
