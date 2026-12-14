import React from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { InlineUsageBars, InlineUsageSkeleton } from './InlineProviderUsage'
import { usedSections } from './usage-headline-sections'
import { getUsageRosterRowState } from './usage-roster-row-state'
import type { UsageRosterAccountProvider, UsageRosterAccountRow } from './usage-roster-accounts'
import { useUsageRosterAccounts } from './use-usage-roster-accounts'
import type { OwnerUsageRateLimits } from './use-owner-usage-rate-limits'

// The usage roster lists every managed login of the owner under its provider row, so many logins
// read at a glance without opening each switcher.

/** One managed login under its provider row: who it is, whether it is live, and its own usage. */
export function UsageAccountRow({ row }: { row: UsageRosterAccountRow }): React.JSX.Element {
  const t = useTranslate()
  const limits = row.usage?.rateLimits ?? null
  const state = limits
    ? getUsageRosterRowState(limits, usedSections(limits, t).length > 0, t)
    : null
  return (
    <div
      data-usage-account={row.id}
      data-usage-account-active={row.active ? 'true' : 'false'}
      className="flex min-w-0 flex-col gap-1 px-3.5 py-1.5 pl-[44px]"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-[12px] text-foreground">{row.label}</span>
        {row.active ? (
          <span className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 text-[10px] text-muted-foreground">
            {t('auto.components.status.bar.UsageRosterPanel.activeAccount', 'Active')}
          </span>
        ) : null}
        {state?.statusLabel ? (
          <span className="ml-auto min-w-0 truncate text-[11px] text-muted-foreground">
            {state.statusLabel}
          </span>
        ) : null}
      </div>
      {row.usage?.isFetching && !limits ? (
        <InlineUsageSkeleton />
      ) : limits && state?.kind === 'usage' ? (
        <InlineUsageBars limits={limits} isFetching={Boolean(row.usage?.isFetching)} />
      ) : !row.usage ? (
        <span className="text-[11px] text-muted-foreground">
          {t('auto.components.status.bar.UsageRosterPanel.noUsageData', 'No usage data')}
        </span>
      ) : null}
    </div>
  )
}

/** The rows themselves, apart from the read, so a test can render them from fixtures. */
export function UsageRosterAccountList({
  provider,
  rows
}: {
  provider: UsageRosterAccountProvider
  rows: UsageRosterAccountRow[]
}): React.JSX.Element | null {
  // A single login is already the provider row; list logins only when there is a choice.
  if (rows.length < 2) {
    return null
  }
  return (
    <div data-usage-accounts={provider} className="pb-1">
      {rows.map((row) => (
        <UsageAccountRow key={row.id} row={row} />
      ))}
    </div>
  )
}

/** Mounted under a provider row; it reads the owner's logins only while the roster is open. */
export function UsageRosterAccountBlock({
  provider,
  ownerUsage
}: {
  provider: UsageRosterAccountProvider
  ownerUsage: OwnerUsageRateLimits
}): React.JSX.Element | null {
  const rows = useUsageRosterAccounts(provider, ownerUsage)
  return <UsageRosterAccountList provider={provider} rows={rows} />
}
