import {
  BotBackupReturnParamsSchema,
  BotBackupStatusParamsSchema,
  BotBackupSwitchParamsSchema
} from '#shared/bots/bot-backup-models'
import { runtimeBotBackupFailover } from '../../../bots/bot-usage-limit-failover-runtime'
import { defineMethod, notShared } from '../core'
import { ownerOnly } from './bots/access/caller-gates'

export const BOT_BACKUP_STATUS_METHOD = defineMethod({
  name: 'bots.backup.status',
  callers: { phone: 'execution-host', teammate: 'refused' },
  ...notShared('workspace'),
  params: BotBackupStatusParamsSchema,
  handler: async (params, context) => {
    ownerOnly(context, 'Only the owner can read a bot backup configuration.')
    return runtimeBotBackupFailover(context.runtime).readStatus(params.botId)
  }
})

export const BOT_BACKUP_SWITCH_METHOD = defineMethod({
  name: 'bots.backup.switch',
  callers: { phone: 'execution-host', teammate: 'refused' },
  ...notShared('workspace'),
  params: BotBackupSwitchParamsSchema,
  handler: async (params, context) => {
    ownerOnly(context, 'Only the owner can switch a bot to a backup model.')
    return runtimeBotBackupFailover(context.runtime).failover.switchSessionManually(params)
  }
})

export const BOT_BACKUP_RETURN_METHOD = defineMethod({
  name: 'bots.backup.return',
  callers: { phone: 'execution-host', teammate: 'refused' },
  ...notShared('workspace'),
  params: BotBackupReturnParamsSchema,
  handler: async (params, context) => {
    ownerOnly(context, 'Only the owner can return a bot to its primary model.')
    const { failover } = runtimeBotBackupFailover(context.runtime)
    const returned = await failover.returnToPrimary(params.botId, { force: true })
    return { returned, pending: !returned && failover.isReturnPending(params.botId) }
  }
})

export const BOT_BACKUP_MODEL_METHODS = [
  BOT_BACKUP_STATUS_METHOD,
  BOT_BACKUP_SWITCH_METHOD,
  BOT_BACKUP_RETURN_METHOD
]
