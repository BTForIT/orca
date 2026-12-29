import { JOB_PRIORITIES, type JobPriority } from '#shared/job-priority'
import { RuntimeClientError } from '../runtime/connection/types'
import { getPresentStringFlag } from './flags'

export function jobPriorityFlag(flags: Map<string, string | boolean>): JobPriority | undefined {
  const value = getPresentStringFlag(flags, 'priority')
  if (value === undefined) {
    return undefined
  }
  const priority = JOB_PRIORITIES.find((level) => level === value)
  if (!priority) {
    throw new RuntimeClientError('invalid_argument', '--priority must be high, normal or low.')
  }
  return priority
}
