import { itemJobPriority, type LowPriorityMode } from '#shared/job-priority'
import { LowPriorityWork } from './low-priority-work'
import { expect, it } from 'vitest'
import { holdsLowPrioritySlot, mayStartNow } from './job-admission'

it('normalizes item priority from hosts with and without the field', () => {
  expect(
    [null, {}, { priority: 'urgent' }, { priority: 'high' }, { priority: 'low' }].map(
      itemJobPriority
    )
  ).toEqual(['normal', 'normal', 'high', 'high', 'low'])
})

it('preserves arrival order across kinds, skips held looks and releases a lost or waiting job', async () => {
  let mode: LowPriorityMode = 'run'
  const queue = new LowPriorityWork(() => mode)
  const started: string[] = []
  const ended = new Set<string>()
  const submit = (id: string, since: number) =>
    queue.enqueue({
      id,
      since,
      active: () => !ended.has(id),
      start: () => started.push(id),
      skipOnHold: id === 'look' ? () => ended.add(id) : undefined
    })
  submit('first', 1)
  submit('second', 2)
  mode = 'hold'
  submit('worker', 4)
  submit('automation', 3)
  submit('look', 5)
  expect(ended.has('look')).toBe(true)
  expect(queue.waiting).toBe(2)
  mode = 'slow'
  queue.finish('first')
  expect(started).toEqual(['first', 'second'])
  ended.add('second')
  await queue.tick()
  expect(started).toEqual(['first', 'second', 'automation'])
  submit('look', 6)
  queue.finish('automation')
  expect(started.at(-1)).toBe('worker')
  mode = 'run'
  queue.drain()
  expect(started).toEqual(['first', 'second', 'automation', 'worker', 'look'])
})

it.each(['run', 'hold', 'slow'] as const)(
  'uses the stored lifecycle to count work and decide admission in %s',
  (mode) => {
    for (const status of [
      'pending',
      'dispatching',
      'dispatched',
      'completed',
      'skipped_missed',
      'skipped_unavailable',
      'skipped_needs_interactive_auth',
      'skipped_precheck',
      'dispatch_failed'
    ]) {
      const active = status === 'dispatching' || status === 'dispatched'
      expect(holdsLowPrioritySlot({ kind: 'automation', status, lowPriority: true })).toBe(active)
      expect(holdsLowPrioritySlot({ kind: 'automation', status, lowPriority: false })).toBe(false)
      expect(
        holdsLowPrioritySlot({
          kind: 'automation',
          status,
          lowPriority: true,
          waitingForPerson: true
        })
      ).toBe(false)
    }
    for (const stage of [
      'waiting_priority',
      'priority_admitted',
      'priority_placing',
      'worktree_creating',
      'worktree_created',
      'terminal_creating',
      'terminal_readying',
      'setup_settled',
      'authority_attached',
      'awaiting_agent',
      'dispatch_input',
      'turn_observation'
    ]) {
      const worker = { kind: 'worker', state: 'starting', stage, lowPriority: true } as const
      expect(holdsLowPrioritySlot(worker)).toBe(stage !== 'waiting_priority')
      expect(holdsLowPrioritySlot({ ...worker, waitingForPerson: true })).toBe(false)
      expect(holdsLowPrioritySlot({ ...worker, lowPriority: false })).toBe(false)
    }
    for (const state of [
      'ready',
      'succeeded',
      'failed',
      'stopping',
      'stop_unknown',
      'stopped',
      'abandoned'
    ]) {
      const worker = { kind: 'worker', state, stage: 'input_accepted', lowPriority: true } as const
      expect(holdsLowPrioritySlot(worker)).toBe(state === 'ready')
      for (const presence of ['gone', 'resting', 'prompt']) {
        expect(holdsLowPrioritySlot({ ...worker, presence })).toBe(false)
      }
    }
    expect(holdsLowPrioritySlot({ kind: 'look', startedAt: 1 })).toBe(true)
    expect(holdsLowPrioritySlot({ kind: 'look', startedAt: 1, endedAt: 2 })).toBe(false)
    expect(holdsLowPrioritySlot({ kind: 'look' })).toBe(false)
    for (const priority of ['low', 'normal', 'high'] as const) {
      const pending = { priority, claimed: false }
      expect(mayStartNow(pending, mode, false)).toBe(priority !== 'low' || mode !== 'hold')
      expect(mayStartNow(pending, mode, true)).toBe(priority !== 'low' || mode === 'run')
      expect(mayStartNow({ ...pending, ownerRun: true }, mode, true)).toBe(true)
      expect(mayStartNow({ ...pending, claimed: true }, mode, true)).toBe(true)
    }
  }
)
