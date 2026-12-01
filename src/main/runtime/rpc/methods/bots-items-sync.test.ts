import { describe, expect, it, vi } from 'vitest'
import {
  BotItemsIntegrationGrant,
  BotItemsSync
} from '../../../../shared/rpc-contract/bots-items-params'
import { BOT_ITEM_SYNC_METHODS, itemSyncDevice } from './bots-items-sync'
import type { RpcContext } from '../core'

describe('item sync principal and payload', () => {
  const runtimePair = {
    caller: { kind: 'paired-device', deviceId: 'rail-device' },
    callerScope: { kind: 'runtime-paired', grants: [] },
    pairedDeviceId: 'rail-device'
  } as const

  it('uses only the authenticated paired integration device', () => {
    expect(itemSyncDevice(runtimePair)).toBe('rail-device')
    for (const context of [
      {},
      { caller: { kind: 'local-cli' } as const },
      { caller: { kind: 'desktop' } as const },
      { ...runtimePair, callerScope: { kind: 'mobile' } as const },
      { ...runtimePair, caller: { ...runtimePair.caller, agent: true as const } },
      { ...runtimePair, pairedDeviceId: 'wrong-device' },
      { ...runtimePair, plugin: { key: 'plugin', name: 'Plugin' } }
    ]) {
      expect(() => itemSyncDevice(context)).toThrow(expect.objectContaining({ code: 'not_owner' }))
    }
  })

  it('requires a version and rejects any caller-supplied principal or broader fields', () => {
    const payload = {
      botId: 'bot',
      uid: 'item',
      source: 'external',
      expectedVersion: 2,
      title: 'New'
    }
    expect(BotItemsSync.safeParse(payload).success).toBe(true)
    expect(
      BotItemsSync.safeParse({
        ...payload,
        title: undefined,
        linkUrl: 'https://tasks.example.test/?task=1'
      }).success
    ).toBe(true)
    for (const invalid of [
      { ...payload, expectedVersion: undefined },
      { ...payload, expectedVersion: 0 },
      { ...payload, deviceId: 'claimed' },
      { ...payload, callerSessionId: 'claimed' },
      { ...payload, status: 'needs_you' },
      { ...payload, description: 'outside scope' },
      { ...payload, links: [] },
      { ...payload, linkUrl: 'https://tasks.example.test/?task=1' },
      { ...payload, title: undefined }
    ]) {
      expect(BotItemsSync.safeParse(invalid).success).toBe(false)
    }
  })

  it('does not let a paired device or ordinary terminal grant itself authority', async () => {
    const grant = BOT_ITEM_SYNC_METHODS[0]!
    const syncGrant = vi.fn()
    const runtime = {
      bots: { assertEnabled: vi.fn() },
      botItems: { store: () => ({ syncGrant }) }
    }
    const params = { source: 'external', deviceId: 'rail-device', enabled: true }
    expect(BotItemsIntegrationGrant.safeParse({ ...params, botId: 'some-bot' }).success).toBe(false)
    for (const ctx of [
      { runtime, caller: { kind: 'local-cli' } },
      { runtime, ...runtimePair }
    ]) {
      // No host-verified session: naming a caller in the payload cannot establish one.
      await expect(
        grant.handler({ ...params, callerSessionId: 'claimed-chat' }, ctx as unknown as RpcContext)
      ).rejects.toThrow(expect.objectContaining({ code: 'invalid_argument' }))
    }
    expect(syncGrant).not.toHaveBeenCalled()
  })
})
