import { expect, it } from 'vitest'
import { HANDLER_GROUPS } from './handler-group-manifest'

it('routes each command to the group that exports its handler', async () => {
  for (const group of HANDLER_GROUPS) {
    const handlers = await group.load()
    expect([...group.keys].sort(), group.name).toEqual(Object.keys(handlers).sort())
  }
})
