import { LOCAL_COMMAND_FLAGS } from '../arguments/args'
import type { CommandSpec } from '../discovery/command-spec'

function folder(action: string, summary: string, args: string, ...flags: string[]): CommandSpec {
  return {
    path: ['bot', 'folder', action],
    summary,
    usage: `orca bot folder ${action}${args ? ` ${args}` : ''} [--json]`,
    allowedFlags: [...LOCAL_COMMAND_FLAGS, ...flags],
    destructive: action === 'remove',
    notes: [
      'Requires the local owner’s running desktop. Use --environment local to override a remote selection.',
      'Run orca bot folder list --json for folder IDs in Manual order and exact hostId/botId keys.',
      'List reads the live sidebar. Changes are checked against desktop UI state. Saving to disk is asynchronous.'
    ]
  }
}

export const BOT_FOLDER_COMMAND_SPECS: CommandSpec[] = [
  folder('list', 'List desktop sidebar folders, members and available bot keys', ''),
  folder('create', 'Create a folder or reuse its exact name', '--name <name>', 'name'),
  folder(
    'move',
    'Move a bot into or out of a folder',
    '--bot <hostId/botId> --to <folder-id|none>',
    'bot',
    'to'
  ),
  folder('rename', 'Rename a folder', '--folder <id> --name <name>', 'folder', 'name'),
  folder(
    'reorder',
    'Set a folder’s position among folders, starting at 1',
    '--folder <id> --position <n>',
    'folder',
    'position'
  ),
  folder('expand', 'Expand a folder', '--folder <id>', 'folder'),
  folder('collapse', 'Collapse a folder', '--folder <id>', 'folder'),
  folder('remove', 'Remove a folder and keep its bots, chats and items', '--folder <id>', 'folder')
]
