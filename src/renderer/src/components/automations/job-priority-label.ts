import type { JobPriority } from '#shared/job-priority'
import type { Translate } from '@/i18n/use-translate'

export function jobPriorityLabel(t: Translate, priority: JobPriority = 'normal'): string {
  switch (priority) {
    case 'high':
      return t('auto.components.automations.priority.high', 'High')
    case 'low':
      return t('auto.components.automations.priority.low', 'Low')
    case 'normal':
      return t('auto.components.automations.priority.normal', 'Normal')
  }
}
