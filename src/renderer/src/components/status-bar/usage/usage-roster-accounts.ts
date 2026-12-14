import { getCodexAccountDisplayLabel } from '../../../../../shared/agent-accounts/codex-account-display-label'
import {
  getManagedAccountInlineLabel,
  getOptionalEmailAccountInlineLabel
} from '../../../../../shared/agent-accounts/managed-account-display-names'
import type {
  ClaudeRateLimitAccountsState,
  CodexRateLimitAccountsState
} from '../../../../../shared/agent-accounts/managed-account-types'
import type {
  InactiveAccountUsage,
  ProviderRateLimits,
  RateLimitState
} from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  getClaudeStatusActiveId,
  normalizeClaudeStatusRuntimeTarget
} from '../accounts/status-bar-claude-accounts'
import {
  getCodexStatusActiveId,
  normalizeCodexStatusRuntimeTarget
} from '../accounts/status-bar-codex-accounts'

export type UsageRosterAccountProvider = 'claude' | 'codex' | 'antigravity'

/** One managed login of the owner host, with the usage that host vouched for. */
export type UsageRosterAccountRow = {
  id: string
  label: string
  active: boolean
  usage: InactiveAccountUsage | null
}

export type UsageRosterAccountRows = Partial<
  Record<UsageRosterAccountProvider, UsageRosterAccountRow[]>
>

/** The live reading, only when it is the active login's own and the owner can vouch for it. */
function liveUsageFor(
  live: ProviderRateLimits | null,
  accountId: string
): InactiveAccountUsage | null {
  const metadata = live?.usageMetadata
  if (!live || metadata?.unverifiableOwner || metadata?.ownerNotSetUp) {
    return null
  }
  // Why: a reading taken on another saved login must not render as this one's.
  const reading = metadata?.readingAccount
  if (reading && reading.accountId !== accountId) {
    return null
  }
  return { accountId, rateLimits: live, updatedAt: live.updatedAt, isFetching: false }
}

function finishRows(
  rows: { id: string; label: string }[],
  activeId: string | null,
  live: ProviderRateLimits | null,
  inactive: InactiveAccountUsage[]
): UsageRosterAccountRow[] {
  // Why: an owner that cannot vouch for its usage vouches for no login's cached numbers either.
  const verifiable = !live?.usageMetadata?.unverifiableOwner
  const built = rows.map((row) => {
    const active = row.id === activeId
    const usage = !verifiable
      ? null
      : active
        ? liveUsageFor(live, row.id)
        : (inactive.find((entry) => entry.accountId === row.id) ?? null)
    return { ...row, active, usage }
  })
  return [...built.filter((row) => row.active), ...built.filter((row) => !row.active)]
}

/**
 * Every managed Claude login of the owner host, active first, host order after.
 * The active row reads the live usage; the rest read the host's inactive-account cache.
 */
export function buildClaudeRosterAccountRows(
  accounts: ClaudeRateLimitAccountsState,
  ownerUsage: RateLimitState
): UsageRosterAccountRow[] {
  const target = normalizeClaudeStatusRuntimeTarget(accounts, ownerUsage.claudeTarget)
  return finishRows(
    accounts.accounts.map((account) => ({
      id: account.id,
      label:
        [getManagedAccountInlineLabel(account), account.organizationName]
          .filter(Boolean)
          .join(' · ') || account.id
    })),
    getClaudeStatusActiveId(accounts, target) ?? null,
    ownerUsage.claude,
    ownerUsage.inactiveClaudeAccounts
  )
}

/** Every managed Codex login of the owner host, as buildClaudeRosterAccountRows lists Claude's. */
export function buildCodexRosterAccountRows(
  accounts: CodexRateLimitAccountsState,
  ownerUsage: RateLimitState
): UsageRosterAccountRow[] {
  const target = normalizeCodexStatusRuntimeTarget(accounts, ownerUsage.codexTarget)
  return finishRows(
    accounts.accounts.map((account) => ({
      id: account.id,
      label: getCodexAccountDisplayLabel(account, accounts.accounts)
    })),
    getCodexStatusActiveId(accounts, target),
    ownerUsage.codex,
    ownerUsage.inactiveCodexAccounts
  )
}

/**
 * Every saved Antigravity login of the owner host, active first, from the accounts the usage
 * stream carries. The active row reads the live usage when the reading is its own; every other
 * row, and an active row billing Google Cloud, reads its last cached reading.
 */
export function buildAntigravityRosterAccountRows(
  ownerUsage: RateLimitState,
  fallbackLabel: string
): UsageRosterAccountRow[] {
  const live = ownerUsage.antigravity
  const metadata = live?.usageMetadata
  const verifiable = !metadata?.unverifiableOwner
  const liveId = metadata?.account?.id ?? null
  const reading = new Set(
    (ownerUsage.inactiveAntigravityReads ?? [])
      .filter((read) => read.status === 'reading')
      .map((read) => read.accountId)
  )
  const rows = (ownerUsage.antigravityAccounts ?? []).map((account) => {
    const cached: InactiveAccountUsage | null = account.rateLimits
      ? {
          accountId: account.accountId,
          rateLimits: account.rateLimits,
          updatedAt: account.rateLimits.updatedAt,
          isFetching: false
        }
      : reading.has(account.accountId)
        ? { accountId: account.accountId, rateLimits: null, updatedAt: 0, isFetching: true }
        : null
    // Why: chats billing Google Cloud leave the live reading without windows; the login keeps its own.
    const useLive =
      account.active &&
      (liveId === null || liveId === account.accountId) &&
      !(metadata?.chatBilledMethod && account.rateLimits)
    const usage = !verifiable
      ? null
      : ((useLive ? liveUsageFor(live, account.accountId) : null) ?? cached)
    return {
      id: account.accountId,
      label: getOptionalEmailAccountInlineLabel(account, fallbackLabel),
      active: account.active,
      usage
    }
  })
  return [...rows.filter((row) => row.active), ...rows.filter((row) => !row.active)]
}
