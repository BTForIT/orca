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
