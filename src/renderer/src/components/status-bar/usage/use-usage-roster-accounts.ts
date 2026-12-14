import { useEffect, useMemo } from 'react'
import {
  emptyClaudeAccountsState,
  emptyCodexAccountsState
} from '@/runtime/provider-accounts/observations/runtime-provider-accounts-client'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { appStoreActions } from '@/store/actions'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '../../../store/index'
import { useProviderAccountList } from '../accounts/use-provider-account-list'
import { getOwnerAccountRows } from '../accounts/owner-account-rows'
import {
  getClaudeAccountRosterSyncKey,
  getCodexAccountSyncKey
} from '../accounts/provider-account-sync-key'
import { resolveClaudeStatusAccountState } from '../accounts/status-bar-claude-accounts'
import { resolveCodexStatusAccountState } from '../accounts/status-bar-codex-accounts'
import {
  buildAntigravityRosterAccountRows,
  buildClaudeRosterAccountRows,
  buildCodexRosterAccountRows,
  type UsageRosterAccountProvider,
  type UsageRosterAccountRow
} from './usage-roster-accounts'
import type { OwnerUsageRateLimits } from './use-owner-usage-rate-limits'

const LOCAL_TARGET: RuntimeClientTarget = { kind: 'local' }
const EMPTY_CLAUDE = emptyClaudeAccountsState()
const EMPTY_CODEX = emptyCodexAccountsState()

/**
 * Every managed login of the usage owner for one provider, read while the roster shows.
 * A remote owner's logins come from the snapshot its usage stream already sent; this device reads
 * its own, and refreshes their inactive usage, each time the roster opens.
 */
export function useUsageRosterAccounts(
  provider: UsageRosterAccountProvider,
  ownerUsage: OwnerUsageRateLimits
): UsageRosterAccountRow[] {
  const ownerId = ownerUsage.remoteOwner?.environmentId ?? null
  const readLocal = ownerId === null
  const settings = useAppStore((s) => s.settings)
  const claudeSyncKey = useAppStore((s) => getClaudeAccountRosterSyncKey(s.settings))
  const codexSyncKey = useAppStore((s) => getCodexAccountSyncKey(s.settings))
  const fetchInactiveClaudeAccountUsage = appStoreActions.fetchInactiveClaudeAccountUsage
  const fetchInactiveCodexAccountUsage = appStoreActions.fetchInactiveCodexAccountUsage
  const fetchInactiveAntigravityAccountUsage = appStoreActions.fetchInactiveAntigravityAccountUsage
  const t = useTranslate()
  const savedLabel = t('accounts.antigravity.saved', 'Saved Google account')
  const antigravityOnHost = ownerUsage.rateLimits.antigravityTarget?.runtime !== 'wsl'
  const claude = useProviderAccountList(
    'claude',
    LOCAL_TARGET,
    claudeSyncKey,
    EMPTY_CLAUDE,
    readLocal && provider === 'claude'
  )
  const codex = useProviderAccountList(
    'codex',
    LOCAL_TARGET,
    codexSyncKey,
    EMPTY_CODEX,
    readLocal && provider === 'codex'
  )

  useEffect(() => {
    // Why: only this device keeps a local inactive-usage cache; a remote owner sends its own.
    if (!readLocal) {
      return
    }
    if (provider === 'claude') {
      void fetchInactiveClaudeAccountUsage()
    } else if (provider === 'codex') {
      void fetchInactiveCodexAccountUsage()
    } else if (antigravityOnHost) {
      // Why: agy reads inactive logins only on the host, as the Antigravity switcher does.
      void fetchInactiveAntigravityAccountUsage()
    }
  }, [
    readLocal,
    provider,
    antigravityOnHost,
    fetchInactiveClaudeAccountUsage,
    fetchInactiveCodexAccountUsage,
    fetchInactiveAntigravityAccountUsage
  ])

  const ownerRateLimits = ownerUsage.rateLimits
  return useMemo(() => {
    if (provider === 'antigravity') {
      // The usage stream carries the owner's saved Antigravity logins, local or remote.
      return buildAntigravityRosterAccountRows(ownerRateLimits, savedLabel)
    }
    if (provider === 'claude') {
      const { roster, rosterKnown } = getOwnerAccountRows(
        'claude',
        ownerUsage,
        claude.accounts,
        EMPTY_CLAUDE
      )
      // Keep the native provider error row without claiming a failed remote account list is known.
      if (!rosterKnown) {
        return []
      }
      const state = resolveClaudeStatusAccountState(settings, roster, ownerId)
      return buildClaudeRosterAccountRows(state, ownerRateLimits)
    }
    const { roster, rosterKnown } = getOwnerAccountRows(
      'codex',
      ownerUsage,
      codex.accounts,
      EMPTY_CODEX
    )
    // Keep the native provider error row without claiming a failed remote account list is known.
    if (!rosterKnown) {
      return []
    }
    const state = resolveCodexStatusAccountState(settings, roster, ownerId)
    return buildCodexRosterAccountRows(state, ownerRateLimits)
  }, [
    provider,
    settings,
    ownerId,
    claude.accounts,
    codex.accounts,
    ownerUsage,
    ownerRateLimits,
    savedLabel
  ])
}
