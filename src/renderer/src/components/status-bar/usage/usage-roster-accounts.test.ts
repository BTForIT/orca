import { describe, expect, it } from 'vitest'
import type {
  ClaudeRateLimitAccountsState,
  CodexRateLimitAccountsState
} from '../../../../../shared/agent-accounts/managed-account-types'
import type { ProviderRateLimits } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { createEmptyRateLimitState } from '../../../../../shared/agent-usage/rate-limits/rate-limit-state-factory'
import {
  buildAntigravityRosterAccountRows,
  buildClaudeRosterAccountRows,
  buildCodexRosterAccountRows
} from './usage-roster-accounts'

const usage = (
  provider: 'claude' | 'codex' | 'antigravity',
  value: number
): ProviderRateLimits => ({
  provider,
  status: 'ok',
  error: null,
  updatedAt: value,
  session: { usedPercent: value, windowMinutes: 300, resetsAt: null, resetDescription: null },
  weekly: null
})

const claudeAccounts: ClaudeRateLimitAccountsState = {
  accounts: [
    {
      id: 'c-inactive',
      email: 'ops@example.com',
      authMethod: 'subscription-oauth',
      organizationName: 'Ops Org',
      createdAt: 1,
      updatedAt: 1,
      lastAuthenticatedAt: 1
    },
    {
      id: 'c-active',
      email: 'main@example.com',
      authMethod: 'subscription-oauth',
      createdAt: 1,
      updatedAt: 1,
      lastAuthenticatedAt: 1
    }
  ],
  activeAccountId: 'c-active',
  activeAccountIdsByRuntime: { host: 'c-active', wsl: {} }
}

const codexAccounts: CodexRateLimitAccountsState = {
  accounts: [
    {
      id: 'x-one',
      email: 'dev@example.com',
      workspaceLabel: 'Team A',
      createdAt: 1,
      updatedAt: 1,
      lastAuthenticatedAt: 1
    },
    {
      id: 'x-two',
      email: 'dev@example.com',
      workspaceLabel: 'Team B',
      createdAt: 1,
      updatedAt: 1,
      lastAuthenticatedAt: 1
    }
  ],
  activeAccountId: 'x-two',
  activeAccountIdsByRuntime: { host: 'x-two', wsl: {} }
}

describe('buildClaudeRosterAccountRows', () => {
  it('lists every managed Claude login, active first, with live and cached usage', () => {
    const ownerUsage = createEmptyRateLimitState({
      claude: usage('claude', 42),
      inactiveClaudeAccounts: [
        {
          accountId: 'c-inactive',
          rateLimits: usage('claude', 88),
          updatedAt: 5,
          isFetching: false
        }
      ]
    })
    const rows = buildClaudeRosterAccountRows(claudeAccounts, ownerUsage)

    expect(rows.map((row) => row.id)).toEqual(['c-active', 'c-inactive'])
    expect(rows[0]).toMatchObject({
      label: 'main@example.com',
      active: true,
      usage: { accountId: 'c-active', rateLimits: usage('claude', 42) }
    })
    expect(rows[1]).toMatchObject({
      label: 'ops@example.com · Ops Org',
      active: false,
      usage: { accountId: 'c-inactive', rateLimits: usage('claude', 88) }
    })
  })

  it('marks no row active when the owner selection is for another runtime', () => {
    const ownerUsage = createEmptyRateLimitState({
      claude: usage('claude', 42),
      claudeTarget: { runtime: 'wsl', wslDistro: 'Ubuntu' }
    })
    const rows = buildClaudeRosterAccountRows(claudeAccounts, ownerUsage)

    expect(rows.every((row) => !row.active)).toBe(true)
    expect(rows.map((row) => row.id)).toEqual(['c-inactive', 'c-active'])
  })

  it('gives the active row no live usage when the reading was of another saved login', () => {
    const live: ProviderRateLimits = {
      ...usage('claude', 42),
      usageMetadata: {
        readingAccount: { accountId: 'c-inactive', runtime: 'host', wslDistro: null }
      }
    }
    const rows = buildClaudeRosterAccountRows(
      claudeAccounts,
      createEmptyRateLimitState({ claude: live })
    )

    expect(rows[0]).toMatchObject({ id: 'c-active', active: true, usage: null })
  })

  it('shows no usage on any row when the owner cannot vouch for its usage', () => {
    const ownerUsage = createEmptyRateLimitState({
      claude: { ...usage('claude', 42), usageMetadata: { unverifiableOwner: true } },
      inactiveClaudeAccounts: [
        {
          accountId: 'c-inactive',
          rateLimits: usage('claude', 88),
          updatedAt: 5,
          isFetching: false
        }
      ]
    })
    const rows = buildClaudeRosterAccountRows(claudeAccounts, ownerUsage)

    expect(rows.map((row) => row.usage)).toEqual([null, null])
  })
})

describe('buildCodexRosterAccountRows', () => {
  it('labels Codex logins that share an email by workspace and leaves unknown usage null', () => {
    const rows = buildCodexRosterAccountRows(
      codexAccounts,
      createEmptyRateLimitState({ codex: usage('codex', 10) })
    )

    expect(rows.map((row) => [row.id, row.active])).toEqual([
      ['x-two', true],
      ['x-one', false]
    ])
    expect(rows[0].label).toContain('Team B')
    expect(rows[1].label).toContain('Team A')
    expect(rows[0].usage?.rateLimits).toEqual(usage('codex', 10))
    expect(rows[1].usage).toBeNull()
  })
})

describe('buildAntigravityRosterAccountRows', () => {
  // The shape a host streams with two saved logins: the selected one active, the other cached.
  const twoLogins = (live: ProviderRateLimits) =>
    createEmptyRateLimitState({
      antigravity: live,
      antigravityTarget: { runtime: 'host', wslDistro: null },
      antigravityAccounts: [
        {
          accountId: 'g-spare',
          email: 'spare@example.com',
          active: false,
          selected: false,
          rateLimits: usage('antigravity', 70)
        },
        {
          accountId: 'g-main',
          email: 'main@example.com',
          displayName: 'Main',
          active: true,
          selected: true,
          rateLimits: usage('antigravity', 5)
        }
      ],
      inactiveAntigravityReads: []
    })

  it('lists both saved logins, active first, with live and cached usage', () => {
    const live: ProviderRateLimits = {
      ...usage('antigravity', 30),
      usageMetadata: { account: { id: 'g-main', email: 'main@example.com' } }
    }
    const rows = buildAntigravityRosterAccountRows(twoLogins(live), 'Saved Google account')

    expect(rows.map((row) => [row.id, row.label, row.active])).toEqual([
      ['g-main', 'Main (main@example.com)', true],
      ['g-spare', 'spare@example.com', false]
    ])
    expect(rows[0].usage?.rateLimits).toEqual(live)
    expect(rows[1].usage?.rateLimits).toEqual(usage('antigravity', 70))
  })

  it('keeps a live reading of another login off the active row', () => {
    const live: ProviderRateLimits = {
      ...usage('antigravity', 30),
      usageMetadata: { account: { id: 'g-spare', email: 'spare@example.com' } }
    }
    const rows = buildAntigravityRosterAccountRows(twoLogins(live), 'Saved Google account')

    expect(rows[0].usage?.rateLimits).toEqual(usage('antigravity', 5))
  })

  it('shows a login with no reading yet as in flight while the host reads it', () => {
    const state = createEmptyRateLimitState({
      antigravityAccounts: [{ accountId: 'g-new', email: null, active: false, rateLimits: null }],
      inactiveAntigravityReads: [{ accountId: 'g-new', status: 'reading' }]
    })
    const rows = buildAntigravityRosterAccountRows(state, 'Saved Google account')

    expect(rows).toEqual([
      {
        id: 'g-new',
        label: 'Saved Google account',
        active: false,
        usage: { accountId: 'g-new', rateLimits: null, updatedAt: 0, isFetching: true }
      }
    ])
  })

  it('shows no usage on any row when the owner cannot vouch for its usage', () => {
    const live: ProviderRateLimits = {
      ...usage('antigravity', 30),
      usageMetadata: { unverifiableOwner: true }
    }
    const rows = buildAntigravityRosterAccountRows(twoLogins(live), 'Saved Google account')

    expect(rows.map((row) => row.usage)).toEqual([null, null])
  })
})
