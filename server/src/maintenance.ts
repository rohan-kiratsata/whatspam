import type { DB } from './db.js'

/**
 * Data minimization:
 * - wipe stored message text older than the retention window (classification metadata is kept)
 * - keep only the most recent N message rows per chat (important messages are always kept so
 *   their protection survives pruning)
 * - trim old activity log and AI cache entries
 */
export function runMaintenance(db: DB, opts: { retentionDays: number; maxMessagesPerChat: number }, now = Date.now()) {
  const cutoff = now - opts.retentionDays * 24 * 3600 * 1000
  const wiped = db.prepare('UPDATE messages SET text = NULL WHERE text IS NOT NULL AND stored_at < ?').run(cutoff).changes
  const pruned = db
    .prepare(`DELETE FROM messages WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, category, ROW_NUMBER() OVER (PARTITION BY chat_jid ORDER BY ts DESC) AS rn FROM messages
      ) WHERE rn > ? AND COALESCE(category, '') != 'important'
    )`)
    .run(opts.maxMessagesPerChat).changes
  db.prepare(`DELETE FROM actions WHERE status IN ('done','failed','skipped') AND updated_at < ?`).run(now - 90 * 24 * 3600 * 1000)
  db.prepare('DELETE FROM ai_cache WHERE created_at < ?').run(now - 90 * 24 * 3600 * 1000)
  if (pruned) {
    db.exec(`UPDATE chats SET msg_count = (SELECT COUNT(*) FROM messages WHERE messages.chat_jid = chats.jid)`)
  }
  return { wiped, pruned }
}
