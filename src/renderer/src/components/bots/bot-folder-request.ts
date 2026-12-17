import { readBotHostListed, readBotHostState, readBots } from '@/lib/bot-catalog-snapshot'
import { selectBotsEnabled } from '@/lib/bots-enabled'
import { useAppStore } from '@/store'
import { reuseEqualJson } from '../../../../shared/reuse-equal-json'
import {
  botSidebarFolderKey,
  botSidebarFolderNameProblem,
  botSidebarFolderOf,
  buildBotSidebarFolderRows,
  mergeBotSidebarBucketOrder,
  normalizeBotSidebarFolderState
} from '../../../../shared/bots/bot-sidebar-folders'
import type {
  BotFolderAnswer,
  BotFolderCommand,
  BotFolderError,
  BotFolderRequest,
  BotFolderResult
} from '../../../../shared/rpc-contract/bot-folder-params'
import { botSidebarEntryKey } from './bot-sidebar-entry-keys'
import {
  botSidebarFolderActions as actions,
  readBotSidebarFolders
} from './bot-sidebar-folder-store'

function folders(bots: BotFolderResult['bots']): BotFolderResult['folders'] {
  const { collapsedGroups } = useAppStore.getState()
  const rows = buildBotSidebarFolderRows(
    bots.map(({ key }) => ({ kind: 'bot' as const, id: key })),
    readBotSidebarFolders(),
    (id) => collapsedGroups.has(botSidebarFolderKey(id))
  )
  return rows.flatMap((row) =>
    row.kind === 'folder'
      ? [{ ...row.folder, collapsed: row.collapsed, members: row.members.map(({ id }) => id) }]
      : []
  )
}

function apply(command: BotFolderCommand, bots: BotFolderResult['bots']): boolean | BotFolderError {
  if (command.action === 'list') {
    return false
  }
  const state = readBotSidebarFolders()
  if (command.action === 'create') {
    if (state.folders.some(({ name }) => name === command.name)) {
      return false
    }
    if (botSidebarFolderNameProblem(state, command.name)) {
      return 'invalid_name'
    }
    actions.create(command.name)
    return true
  }
  const folder = state.folders.find(({ id }) => id === command.folderId)
  if (!folder && command.folderId !== null) {
    return 'unknown_folder'
  }
  if (command.action === 'move') {
    const matches = bots.filter(({ key }) => key === command.botKey)
    if (matches.length !== 1 || !matches[0]?.available) {
      return 'unavailable_bot'
    }
    if (botSidebarFolderOf(state, command.botKey) === command.folderId) {
      return false
    }
    actions.moveBot(command.botKey, command.folderId)
    return true
  }
  const { folderId } = command
  switch (command.action) {
    case 'rename':
      if (folder?.name === command.name) {
        return false
      }
      if (botSidebarFolderNameProblem(state, command.name, folderId)) {
        return 'invalid_name'
      }
      actions.rename(folderId, command.name)
      break
    case 'remove':
      actions.delete(folderId)
      break
    case 'collapse':
    case 'expand':
      if (
        useAppStore.getState().collapsedGroups.has(botSidebarFolderKey(folderId)) ===
        (command.action === 'collapse')
      ) {
        return false
      }
      actions.toggleFolded(folderId)
      break
    case 'reorder': {
      const keys = folders([]).map(({ id }) => botSidebarFolderKey(id))
      if (command.position > keys.length) {
        return 'invalid_position'
      }
      const key = botSidebarFolderKey(folderId)
      const index = keys.indexOf(key)
      if (index === command.position - 1) {
        return false
      }
      // Unsaved folders lead. Keep every other row in its saved slot, including offline hosts.
      const top = [...keys.filter((id) => !state.topOrder.includes(id)), ...state.topOrder]
      keys.splice(index, 1)
      keys.splice(command.position - 1, 0, key)
      actions.setTopOrder(mergeBotSidebarBucketOrder(top, keys))
      break
    }
  }
  return true
}

// ui.set is optimistic. Read behind the action's writes, including when retrying a lost reply.
async function confirmedByDesktop(): Promise<boolean> {
  const { botSidebarFolders, collapsedGroups } = useAppStore.getState()
  const folds = (keys: Iterable<string>) =>
    [...keys].filter((key) => key.startsWith(botSidebarFolderKey(''))).sort()
  const expected = folds(collapsedGroups)
  const saved = await window.api.ui.get()
  const actual = normalizeBotSidebarFolderState(saved.botSidebarFolders)
  return (
    reuseEqualJson(botSidebarFolders, actual) === botSidebarFolders &&
    reuseEqualJson(expected, folds(saved.collapsedGroups)) === expected
  )
}

export async function handleBotFolderRequest({
  command,
  expiresAt
}: BotFolderRequest): Promise<BotFolderAnswer> {
  const state = useAppStore.getState()
  if (
    !state.persistedUIReady ||
    !state.hydrationSucceeded ||
    !state.settings ||
    !selectBotsEnabled(state) ||
    !readBotHostListed('local')
  ) {
    return { errorCode: 'not_ready' }
  }
  try {
    const bots = readBots().map((bot) => ({
      key: botSidebarEntryKey(bot),
      name: bot.name,
      available: readBotHostListed(bot.hostId) && readBotHostState(bot.hostId) === 'live'
    }))
    if (Date.now() >= expiresAt) {
      return { errorCode: 'request_expired' }
    }
    const changed = apply(command, bots)
    if (typeof changed === 'string') {
      return { errorCode: changed }
    }
    const result = { changed, folders: folders(bots), bots }
    if (command.action !== 'list' && !(await confirmedByDesktop().catch(() => false))) {
      return { errorCode: 'save_unconfirmed' }
    }
    return { result }
  } catch {
    return { errorCode: 'request_failed' }
  }
}
