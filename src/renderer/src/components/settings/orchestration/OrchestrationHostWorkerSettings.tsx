import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { useEffect, useState } from 'react'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { useNow } from '@/lib/window-activity/use-now'
import { LOW_PRIORITY_MODES } from '#shared/job-priority'
import {
  NumberField,
  SettingsRow,
  SettingsSegmentedControl,
  SettingsSwitchRow
} from '../form-controls/SettingsFormControls'
import type { SettingsHostScope } from '@/runtime/hosts/selection/settings-host-scope'
import {
  getHostSettingUnsupportedNote,
  getHostSettingUpdateFailedMessage,
  useHostSetting
} from '../host-scope/use-host-setting'
import { usePickedSettingsHostName } from '../host-scope/setting-scope-label'
import { getLocalExecutionHostLabel } from '../../../../../shared/execution-host/execution-host'
import {
  getNestedWorkerDepthDescription,
  getNestedWorkerDepthTitle
} from './nested-worker-depth-copy'
import {
  getWorkerAutoReleaseDescription,
  getWorkerAutoReleaseTitle
} from './worker-auto-release-copy'
import {
  getCoordinatorApprovalsDescription,
  getCoordinatorApprovalsTitle
} from './coordinator-approvals-copy'
import { useTranslate } from '../../../i18n/use-translate'

type OrchestrationHostWorkerSettingsProps = {
  hostScope: SettingsHostScope
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void | Promise<void>
}

/** A coordinator's own host enforces these, so the rows read and write the host Settings shows. */
export function OrchestrationHostWorkerSettings({
  hostScope,
  settings,
  updateSettings
}: OrchestrationHostWorkerSettingsProps): React.JSX.Element {
  const t = useTranslate()
  const hostLabel = usePickedSettingsHostName() ?? getLocalExecutionHostLabel()
  const host = {
    owner: hostScope.target,
    available: hostScope.available,
    localSettings: settings,
    updateLocalSettings: updateSettings,
    updateFailedMessage: getHostSettingUpdateFailedMessage(hostLabel, t)
  }
  const priority = useHostSetting({ ...host, settingKey: 'lowPriorityWork' })
  const mode = 'value' in priority.setting ? priority.setting.value : undefined
  const [waiting, setWaiting] = useState<number>()
  const now = useNow(30_000, hostScope.available && mode !== undefined)
  const environment =
    hostScope.target.kind === 'environment' ? hostScope.target.environmentId : null
  useEffect(() => {
    let current = true
    if (hostScope.available && mode) {
      void callRuntimeRpc<{ lowPriorityWaiting?: number }>(
        environment ? { kind: 'environment', environmentId: environment } : { kind: 'local' },
        'settings.get'
      ).then(
        (reply) => current && setWaiting(reply.lowPriorityWaiting),
        () => current && setWaiting(undefined)
      )
    }
    return () => {
      current = false
    }
  }, [environment, hostScope.available, mode, now])
  const priorityTitle = t('auto.components.automations.priority.setting', 'Low-priority work')
  const labels = {
    run: t('auto.components.automations.priority.run', 'Run'),
    slow: t('auto.components.automations.priority.limit', 'Slow'),
    hold: t('auto.components.automations.priority.hold', 'Hold')
  }
  const depth = useHostSetting({ ...host, settingKey: 'nestedWorkerMaxDepth' })
  const autoRelease = useHostSetting({
    ...host,
    settingKey: 'orchestrationWorkerAutoReleaseEnabled'
  })
  const approvals = useHostSetting({
    ...host,
    settingKey: 'orchestrationCoordinatorApprovalsEnabled'
  })
  const updateNote = getHostSettingUnsupportedNote(hostLabel, t)
  const loadFailedNote = t(
    'components.settings.hostScope.loadFailed',
    'Could not load settings for this host.'
  )
  const note = (state: string): string | undefined =>
    state === 'error' || !hostScope.available
      ? loadFailedNote
      : state === 'unsupported' || state === 'read-only'
        ? updateNote
        : undefined
  const depthState = depth.readOnly ? 'read-only' : depth.setting.state
  const autoReleaseState = autoRelease.readOnly ? 'read-only' : autoRelease.setting.state
  const approvalsState = approvals.readOnly ? 'read-only' : approvals.setting.state
  return (
    <>
      <SettingsRow
        setting="lowPriorityWork"
        label={priorityTitle}
        labelAccessory={
          waiting !== undefined && mode ? (
            <span className="text-sm text-muted-foreground">
              {t('auto.components.automations.priority.count', '{{waiting}} waiting', { waiting })}
            </span>
          ) : undefined
        }
        description={
          note(priority.readOnly ? 'read-only' : priority.setting.state) ??
          t(
            'auto.components.automations.priority.description',
            'Slow runs one low-priority job at a time. Hold queues automations and workers and skips Look around. Running jobs keep going.'
          )
        }
        control={
          <SettingsSegmentedControl
            ariaLabel={priorityTitle}
            value={mode ?? 'run'}
            options={LOW_PRIORITY_MODES.map((value) => ({
              value,
              label: labels[value],
              disabled:
                priority.readOnly || priority.setting.state !== 'ready' || !hostScope.available
            }))}
            onChange={(value) => void priority.update(value)}
          />
        }
      />
      <NumberField
        label={getNestedWorkerDepthTitle(t)}
        description={note(depthState) ?? getNestedWorkerDepthDescription(t)}
        value={'value' in depth.setting ? depth.setting.value : undefined}
        min={1}
        integer
        disabled={depthState !== 'ready' || !hostScope.available}
        onChange={(nestedWorkerMaxDepth) => void depth.update(nestedWorkerMaxDepth)}
      />
      <SettingsSwitchRow
        label={getWorkerAutoReleaseTitle(t)}
        description={note(autoReleaseState) ?? getWorkerAutoReleaseDescription(t)}
        checked={'value' in autoRelease.setting && autoRelease.setting.value}
        ariaLabel={getWorkerAutoReleaseTitle(t)}
        disabled={autoReleaseState !== 'ready' || !hostScope.available}
        onChange={() => {
          if ('value' in autoRelease.setting) {
            void autoRelease.update(!autoRelease.setting.value)
          }
        }}
      />
      <SettingsSwitchRow
        label={getCoordinatorApprovalsTitle(t)}
        description={note(approvalsState) ?? getCoordinatorApprovalsDescription(t, hostLabel)}
        checked={'value' in approvals.setting && approvals.setting.value}
        ariaLabel={getCoordinatorApprovalsTitle(t)}
        disabled={approvalsState !== 'ready' || !hostScope.available}
        onChange={() => {
          if ('value' in approvals.setting) {
            void approvals.update(!approvals.setting.value)
          }
        }}
      />
    </>
  )
}
