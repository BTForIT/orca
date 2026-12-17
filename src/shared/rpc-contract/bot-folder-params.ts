import * as z from 'zod'
import { BOT_SIDEBAR_FOLDER_NAME_MAX, type BotSidebarFolder } from '../bots/bot-sidebar-folders'
import { lazyZodSchema } from '../schema/lazy-zod-schema'

export const BotFolderParams = lazyZodSchema(() => {
  const folderId = z.string().min(1)
  const name = z.string().trim().min(1).max(BOT_SIDEBAR_FOLDER_NAME_MAX)
  return z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('create'), name }),
    z.strictObject({
      action: z.literal('move'),
      botKey: z.string().min(1),
      folderId: folderId.nullable()
    }),
    z.strictObject({ action: z.literal('rename'), folderId, name }),
    z.strictObject({ action: z.literal('reorder'), folderId, position: z.int().positive() }),
    z.strictObject({ action: z.enum(['expand', 'collapse', 'remove']), folderId })
  ])
})

export type BotFolderCommand = z.infer<typeof BotFolderParams>
export type BotFolderResult = {
  changed: boolean
  folders: (BotSidebarFolder & { collapsed: boolean; members: string[] })[]
  bots: { key: string; name: string; available: boolean }[]
}
export type BotFolderError =
  | 'not_ready'
  | 'request_expired'
  | 'invalid_name'
  | 'unknown_folder'
  | 'unavailable_bot'
  | 'invalid_position'
  | 'save_unconfirmed'
  | 'request_failed'
export type BotFolderAnswer = { result: BotFolderResult } | { errorCode: BotFolderError }
export type BotFolderRequest = { requestId: string; command: BotFolderCommand; expiresAt: number }
