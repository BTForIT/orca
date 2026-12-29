import { expect, it } from 'vitest'
import { prepareAutomationLaunchSetup } from './automation-capability-probe'

const peer = { kind: 'runtime', environmentId: 'peer', pairingRevision: 1 } as const

it.each(['low', 'high'] as const)(
  'rejects a move that would drop %s priority before deleting the source',
  async (priority) => {
    const input = { priority }
    await expect(prepareAutomationLaunchSetup(peer, input, { capabilities: [] })).rejects.toThrow(
      /priority/i
    )
    await expect(
      prepareAutomationLaunchSetup(peer, input, { capabilities: ['jobs.priority.v1'] })
    ).resolves.toEqual(input)
  }
)

it('allows ordinary edits on older hosts', async () => {
  const input = { priority: 'normal' } as const
  await expect(prepareAutomationLaunchSetup(peer, input, { capabilities: [] })).resolves.toEqual(
    input
  )
})
