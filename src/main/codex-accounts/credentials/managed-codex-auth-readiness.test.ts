import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createCodexAccountRecord,
  createCodexAuthJson,
  createManagedAuth,
  setupRuntimeHomeTest,
  teardownRuntimeHomeTest,
  testState
} from '../runtime-home/runtime-home-service-test-harness'
import { createSettings } from '../runtime-home/runtime-home-settings-test-fixtures'
import {
  hasStoredCodexSubscription,
  isCodexHomeAuthReadyForLaunch,
  readStoredCodexCredentialState
} from './managed-codex-auth-readiness'

const ACCOUNT_ID = 'acct-access-only'

function withoutTokens(auth: string, drop: string[]): string {
  const parsed = JSON.parse(auth) as { tokens: Record<string, unknown> }
  for (const key of drop) {
    delete parsed.tokens[key]
  }
  return JSON.stringify(parsed)
}

describe('a managed Codex home renewed on another machine', () => {
  let root: string

  beforeEach(() => {
    setupRuntimeHomeTest()
    root = testState.userDataDir
  })

  afterEach(teardownRuntimeHomeTest)

  function launchReady(auth: string): boolean {
    const home = createManagedAuth(root, ACCOUNT_ID, auth)
    const settings = createSettings({
      codexManagedAccounts: [createCodexAccountRecord(ACCOUNT_ID, 'work@example.test', 'provider-a', home)]
    })
    return isCodexHomeAuthReadyForLaunch({ codexHomePath: home, settings, target: { runtime: 'host' } })
  }

  it('launches with access and id tokens and an empty refresh token', () => {
    const auth = createCodexAuthJson('work@example.test', 'provider-a', '')
    expect(launchReady(auth)).toBe(true)
    expect(hasStoredCodexSubscription(auth)).toBe(true)
  })

  it('launches when the refresh token is absent', () => {
    const auth = withoutTokens(createCodexAuthJson('work@example.test', 'provider-a', 'fixture'), [
      'refresh_token'
    ])
    expect(launchReady(auth)).toBe(true)
    expect(hasStoredCodexSubscription(auth)).toBe(true)
  })

  it('still launches a complete sign-in', () => {
    expect(launchReady(createCodexAuthJson('work@example.test', 'provider-a', 'fixture'))).toBe(true)
  })

  it('is incomplete without an access token or an id token', () => {
    for (const drop of [['access_token'], ['id_token']]) {
      const auth = withoutTokens(createCodexAuthJson('work@example.test', 'provider-a', 'fixture'), drop)
      expect(launchReady(auth)).toBe(false)
      expect(hasStoredCodexSubscription(auth)).toBe(false)
      expect(readStoredCodexCredentialState(join(root, 'codex-accounts', ACCOUNT_ID, 'home', 'auth.json'))).toBe(
        'incomplete'
      )
    }
  })
})
