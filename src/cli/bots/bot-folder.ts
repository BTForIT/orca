import type { BotFolderCommand, BotFolderResult } from '../../shared/rpc-contract/bot-folder-params'
import { getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'

function formatFolders({ folders, bots }: BotFolderResult): string {
  const lines = folders.map(({ id, name, collapsed, members }, index) =>
    `${index + 1}. ${name} (${id}, ${collapsed ? 'collapsed' : 'expanded'})  ${members.join(' ')}`.trimEnd()
  )
  if (!lines.length) {
    lines.push('No bot folders.')
  }
  for (const bot of bots) {
    lines.push(`${bot.key}  ${bot.name}${bot.available ? '' : ' (unavailable)'}`)
  }
  return lines.join('\n')
}

function folderHandler(
  parse: (value: (flag: string) => string) => BotFolderCommand
): CommandHandler {
  return async ({ client, flags, json }) => {
    if (client.isRemote) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Bot folders belong to the local desktop. Use --environment local.'
      )
    }
    const command = parse((flag) => getRequiredStringFlag(flags, flag))
    printResult(
      await client.call<BotFolderResult>('desktop.botFolder', command),
      json,
      formatFolders
    )
  }
}

export const BOT_FOLDER_HANDLERS: Record<string, CommandHandler> = {
  'bot folder list': folderHandler(() => ({ action: 'list' })),
  'bot folder create': folderHandler((get) => ({ action: 'create', name: get('name') })),
  'bot folder move': folderHandler((get) => {
    const to = get('to')
    return { action: 'move', botKey: get('bot'), folderId: to === 'none' ? null : to }
  }),
  'bot folder rename': folderHandler((get) => ({
    action: 'rename',
    folderId: get('folder'),
    name: get('name')
  })),
  'bot folder reorder': folderHandler((get) => {
    const position = get('position')
    if (!/^[1-9]\d*$/.test(position)) {
      throw new RuntimeClientError('invalid_argument', 'Use a positive integer for --position.')
    }
    return { action: 'reorder', folderId: get('folder'), position: Number(position) }
  }),
  'bot folder expand': folderHandler((get) => ({ action: 'expand', folderId: get('folder') })),
  'bot folder collapse': folderHandler((get) => ({ action: 'collapse', folderId: get('folder') })),
  'bot folder remove': folderHandler((get) => ({ action: 'remove', folderId: get('folder') }))
}
