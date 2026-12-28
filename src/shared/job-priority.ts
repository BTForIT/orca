export const LOW_PRIORITY_MODES = ['run', 'slow', 'hold'] as const
export type LowPriorityMode = (typeof LOW_PRIORITY_MODES)[number]

export function priorityWaitReason(mode: LowPriorityMode): string {
  return mode === 'hold'
    ? 'Waiting because low-priority work is on hold.'
    : 'Waiting for earlier low-priority work on this host.'
}

export const JOB_PRIORITIES = ['high', 'normal', 'low'] as const
export type JobPriority = (typeof JOB_PRIORITIES)[number]

export function itemJobPriority(item: unknown): JobPriority {
  if (!item || typeof item !== 'object' || !('priority' in item)) {
    return 'normal'
  }
  return item.priority === 'urgent' || item.priority === 'high'
    ? 'high'
    : item.priority === 'low'
      ? 'low'
      : 'normal'
}
