import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createApi } from './api.js'
import { AiService } from './ai/service.js'
import { DashboardAuth } from './auth.js'
import { loadConfig } from './config.js'
import { openDb } from './db.js'
import { Engine } from './engine.js'
import { logger } from './logger.js'
import { runMaintenance } from './maintenance.js'
import { ActionQueue } from './queue.js'
import { SettingsStore } from './settings.js'
import { Store } from './store.js'
import { WhatsAppManager } from './whatsapp/manager.js'

async function main() {
  const cfg = loadConfig()
  if (!cfg.dashboardPassword || cfg.dashboardPassword.length < 8) {
    logger.fatal('DASHBOARD_PASSWORD must be set (at least 8 characters). Refusing to start.')
    process.exit(1)
  }
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })

  const db = openDb(cfg.dbPath)
  const settings = new SettingsStore(db)
  const store = new Store(db)
  const engine = new Engine(store, settings)
  const wa = new WhatsAppManager(cfg, engine)
  const queue = new ActionQueue(store, settings, engine, wa, cfg.queueIntervalMs)
  const ai = new AiService(db, settings, cfg, engine)
  engine.hooks = {
    enqueue: (jid, action, source, reason) => void queue.enqueue(jid, action, source, reason),
    aiActive: () => ai.effective().active,
    aiThreshold: () => cfg.ai.confidenceThreshold,
    pokeAi: () => void ai.runOnce(),
  }

  // Apply rule changes from upgrades to stored chats. Never triggers automation.
  engine.evaluateAll()

  const auth = new DashboardAuth(cfg.dashboardPassword, cfg.dataDir, cfg.sessionSecret)
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 'loopback')
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'")
    next()
  })
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, whatsapp: wa.state, uptime: Math.round(process.uptime()) })
  })
  app.use('/api', createApi({ store, engine, settings, queue, wa, ai, auth, aiAllowed: cfg.ai.allowed }))

  const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web')
  if (fs.existsSync(webDir)) {
    app.use(express.static(webDir, { index: false, maxAge: '1h' }))
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')))
  }

  const server = app.listen(cfg.port, cfg.host, () => logger.info(`Dashboard on http://${cfg.host}:${cfg.port}`))

  const maintain = () => {
    try {
      const r = runMaintenance(db, cfg)
      if (r.wiped || r.pruned) logger.info(r, 'maintenance')
    } catch (e) {
      logger.error({ err: String(e) }, 'maintenance failed')
    }
  }
  maintain()
  const maintTimer = setInterval(maintain, 3600_000)

  queue.start()
  ai.start()
  if (ai.effective().active || ai.effective().apiKey) {
    void ai.verify().then((r) => logger.info({ ok: r.ok }, `AI model check: ${r.message}`))
  }
  try {
    await wa.init()
  } catch (e) {
    logger.error({ err: e instanceof Error ? e.message : String(e) }, 'WhatsApp init failed')
  }

  const shutdown = async (sig: string) => {
    logger.info(`${sig} received, shutting down`)
    clearInterval(maintTimer)
    queue.stop()
    ai.stop()
    server.close()
    try {
      await wa.disconnect()
    } catch {
      /* ignore */
    }
    db.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

main().catch((e) => {
  logger.fatal({ err: e instanceof Error ? e.message : String(e) }, 'fatal startup error')
  process.exit(1)
})
