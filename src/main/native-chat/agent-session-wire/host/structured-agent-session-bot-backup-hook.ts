export type StructuredAgentSessionBotBackupState = {
  backupState: 'switching' | 'ask-backup' | 'backups-exhausted'
  backupResetsAt?: number
}

export type StructuredAgentSessionBotBackupHook = {
  onCutObserved: (
    sessionId: string,
    cut: {
      turnItemId: string
      resetsAt?: number
      turnEndedAt?: number
      chain: number
      fence?: number
    }
  ) => void
  readCutState: (
    sessionId: string,
    turnItemId: string
  ) => StructuredAgentSessionBotBackupState | undefined
  isSwitching: (sessionId: string, turnItemId: string) => boolean
  isSuperseded: (sessionId: string, turnItemId: string) => boolean
}
