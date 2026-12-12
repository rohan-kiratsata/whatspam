import path from 'node:path'

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())
}

function num(v: string | undefined, def: number): number {
  const n = Number(v)
  return v === undefined || v === '' || Number.isNaN(n) ? def : n
}

export interface AppConfig {
  host: string
  port: number
  dataDir: string
  dbPath: string
  authDbPath: string
  dashboardPassword: string
  sessionSecret?: string
  baileysLogLevel: string
  logLevel: string
  syncFullHistory: boolean
  retentionDays: number
  maxMessagesPerChat: number
  queueIntervalMs: number
  ai: {
    allowed: boolean
    envApiKey: string
    envModel: string
    batchSize: number
    confidenceThreshold: number
    inputPricePerM?: number
    outputPricePerM?: number
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = path.resolve(env.DATA_DIR || './data')
  return {
    host: env.HOST || '127.0.0.1',
    port: num(env.PORT, 3080),
    dataDir,
    dbPath: path.join(dataDir, 'whatspam.db'),
    authDbPath: path.join(dataDir, 'auth', 'baileys-auth.db'),
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || undefined,
    baileysLogLevel: env.BAILEYS_LOG_LEVEL || 'error',
    logLevel: env.LOG_LEVEL || 'info',
    syncFullHistory: bool(env.SYNC_FULL_HISTORY, false),
    retentionDays: num(env.MESSAGE_RETENTION_DAYS, 30),
    maxMessagesPerChat: num(env.MAX_MESSAGES_PER_CHAT, 50),
    queueIntervalMs: num(env.QUEUE_INTERVAL_MS, 1500),
    ai: {
      allowed: bool(env.AI_CLASSIFICATION_ENABLED, true),
      envApiKey: env.GEMINI_API_KEY || '',
      envModel: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      batchSize: Math.min(Math.max(num(env.AI_BATCH_SIZE, 20), 1), 50),
      confidenceThreshold: Math.min(Math.max(num(env.AI_CONFIDENCE_THRESHOLD, 0.95), 0.5), 1),
      inputPricePerM: env.AI_INPUT_PRICE_PER_M ? num(env.AI_INPUT_PRICE_PER_M, 0) : undefined,
      outputPricePerM: env.AI_OUTPUT_PRICE_PER_M ? num(env.AI_OUTPUT_PRICE_PER_M, 0) : undefined,
    },
  }
}
