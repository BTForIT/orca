import {
  DESKTOP_OPEN_MOBILE_PAIRING_METHOD,
  DesktopOpenMobilePairingParamsSchema
} from '../../../../../shared/remote-runtime/pairing/paired-desktop-mobile-offer-contract'
import { defineMethod } from '../../core'
import { getRuntimeDesktopSurface } from '../../../construction/runtime-desktop-surface'
import { isWslMoveWindowWriteHeld } from '../../../../persistence/moving-wsl-projects/quiescence/wsl-move-window-write-hold'
import {
  BotFolderParams,
  type BotFolderAnswer,
  type BotFolderError,
  type BotFolderRequest
} from '../../../../../shared/rpc-contract/bot-folder-params'
import {
  requestBackgroundWindowOpen,
  requestMobilePairingUiOpen
} from '../../../../window/activation/background-window-open'

const BOT_FOLDER_ERRORS: Record<BotFolderError, string> = {
  not_ready: 'The desktop Bots sidebar is disabled or not ready.',
  request_expired: 'Bot folder request expired.',
  invalid_name: 'Choose a unique folder name.',
  unknown_folder: 'Unknown folder ID. Run orca bot folder list --json.',
  unavailable_bot: 'Use one available hostId/botId key from orca bot folder list --json.',
  invalid_position: 'Position exceeds the number of folders.',
  save_unconfirmed:
    'Bot folder save unconfirmed. The live sidebar may have changed. Check orca bot folder list.',
  request_failed: 'Bot folder request failed.'
}

export const DESKTOP_WINDOW_METHODS = [
  defineMethod({
    name: 'desktop.botFolder',
    permission: 'desktop-control',
    share: 'not-shared',
    params: BotFolderParams,
    handler: async (command, ctx) => {
      if (
        ctx.caller?.kind !== 'local-cli' ||
        (ctx.callerScope && ctx.callerScope.kind !== 'owner') ||
        ctx.plugin ||
        ctx.clientKind ||
        ctx.pairedDeviceId
      ) {
        throw new Error('Bot folders require the local desktop owner.')
      }
      const desktop = getRuntimeDesktopSurface()
      const windowId = desktop.trustedUIWindowId?.()
      if (
        windowId == null ||
        !ctx.runtime.isAuthoritativeWindowLive(windowId) ||
        !desktop.hasLiveRenderer(windowId) ||
        isWslMoveWindowWriteHeld()
      ) {
        throw new Error('Bot folders require one live, authoritative Orca desktop.')
      }
      ctx.runtime.assertGraphReady()
      const timeoutMs = 5_000
      const payload: Omit<BotFolderRequest, 'requestId'> = {
        command,
        expiresAt: Date.now() + timeoutMs
      }
      const reply = await desktop.requestRenderer<BotFolderAnswer & { requestId: string }>(
        windowId,
        {
          channel: 'ui:botFolderRequest',
          replyChannel: 'ui:botFolderReply',
          payload,
          signal: ctx.signal,
          timeoutMs,
          timeoutMessage:
            'Bot folder request timed out. Check orca bot folder list before retrying.'
        }
      )
      if ('errorCode' in reply) {
        throw new Error(BOT_FOLDER_ERRORS[reply.errorCode])
      }
      return reply.result
    }
  }),
  // `orca open` asks the running app instead of relaunching it, which would hand it the foreground.
  defineMethod({
    name: 'desktop.openWindowInBackground',
    permission: 'desktop-control',
    share: 'not-shared',
    params: null,
    handler: async () => ({ requested: requestBackgroundWindowOpen() })
  }),
  // Opens Settings > Mobile on screen; owner desktop only, never mints or returns credentials.
  defineMethod({
    name: DESKTOP_OPEN_MOBILE_PAIRING_METHOD,
    permission: 'desktop-control',
    share: 'not-shared',
    params: DesktopOpenMobilePairingParamsSchema,
    handler: ({ environmentId }, ctx) => {
      if (ctx.callerScope && ctx.callerScope.kind !== 'owner') {
        throw new Error('desktop_owner_required')
      }
      return {
        opened: requestMobilePairingUiOpen(environmentId),
        host: environmentId ?? 'local'
      }
    }
  })
]
