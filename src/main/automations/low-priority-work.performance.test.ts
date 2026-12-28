import * as workerPresence from '../runtime/orchestration/db/worker-presence/worker-presence-store'
import { reportWorkerStopsAcrossRestart } from '../runtime/orchestration/workers/turn-stops/restart-worker-stop-report'
// Held workers previously performed a writer-side SQLite read per dispatch on every tick.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { countIo, expectIoAtScale } from '#shared/testing/operation-count.test-support'
import { closeTestStores, testState } from '../persistence/persistence-test-harness'
import {
  createWorkerReleaseFixture,
  isStartReceipt
} from '../runtime/rpc/methods/orchestration/worker/release/worker-release.test-fixture'
import { recoverPriorityWorkers } from '../runtime/rpc/methods/orchestration/worker/start/priority-worker-start'
import { storeWith } from './automation-launch.test-fixture'
import { lowPriorityWork } from './low-priority-work'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: { isEncryptionAvailable: () => false }
}))

it('restores and observes waiting workers without per-dispatch writer reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-priority-'))
  vi.useFakeTimers({ toFake: ['Date'] })
  const io = countIo()
  try {
    await expectIoAtScale(
      async (size) => {
        testState.dir = mkdtempSync(join(root, 'profile-'))
        const { store } = await storeWith()
        store.updateSettings({ lowPriorityWork: 'hold' })
        const { db, runtime, call, activeRunId } = createWorkerReleaseFixture(store)
        const queue = lowPriorityWork(store)
        for (let n = 0; n < size; n++) {
          const task = db.tasks.createTask({ runId: activeRunId, spec: 'Review changes' })
          const receipt = await call('orchestration.workerStart', {
            task: task.id,
            from: 'term_coord',
            priority: 'low',
            agent: 'codex'
          })
          if (!isStartReceipt(receipt)) {
            throw new Error('Missing dispatch')
          }
          queue.forget(receipt.dispatchId)
        }
        await store.flushPendingOrThrowAsync({ drainToStableGeneration: true })
        io.spy('sql', workerPresence, 'readWorkerPresence')
        io.spy('sql', db.workerDispatches, 'getWorkerDispatch')
        io.spy('sql', db.dispatches, 'getDispatchContextById')
        io.spy('sql', db.tasks, 'getTask')
        io.spy('sql', db.runs, 'getRun')
        return { queue, runtime, db }
      },
      async ({ queue, runtime, db }, size) => {
        await reportWorkerStopsAcrossRestart({
          db,
          chats: null,
          reportDeps: { getDb: () => db, isWaitingForMail: () => false, notify: () => {} },
          reportRestingPane: async () => {},
          reportUnconfirmedStart: async () => {
            throw new Error('Unplaced workers cannot have sent a brief')
          },
          recoverPriorityWorkers: (rows) => recoverPriorityWorkers(runtime, rows)
        })
        await queue.tick()
        expect(queue.waiting).toBe(size)
      },
      { io, n: 1, ceiling: { sql: 0, rpc: 0, fs: 0 }, cleanup: ({ db }) => db.close() }
    )
  } finally {
    io.restore()
    await closeTestStores()
    vi.useRealTimers()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  }
})
