import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'

export type DB = Database.Database

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  jid TEXT PRIMARY KEY,
  wa_jid TEXT NOT NULL,
  name TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  archived_by_app INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER,
  muted_by_app INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  conversation_ts INTEGER,
  last_msg_ts INTEGER,
  i_replied INTEGER NOT NULL DEFAULT 0,
  marketing_thread INTEGER NOT NULL DEFAULT 0,
  msg_count INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  reason TEXT,
  confidence REAL,
  is_protected INTEGER NOT NULL DEFAULT 0,
  auto_eligible INTEGER NOT NULL DEFAULT 0,
  history_incomplete INTEGER NOT NULL DEFAULT 1,
  classified_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chats_category ON chats(category);
CREATE INDEX IF NOT EXISTS idx_chats_last ON chats(last_msg_ts DESC);

CREATE TABLE IF NOT EXISTS jid_alias (
  alias TEXT PRIMARY KEY,
  jid TEXT NOT NULL
);

-- Known LID <-> phone number pairs, kept even when the chat is not known yet.
CREATE TABLE IF NOT EXISTS lid_map (
  lid TEXT PRIMARY KEY,
  pn TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lid_map_pn ON lid_map(pn);

CREATE TABLE IF NOT EXISTS contacts (
  jid TEXT PRIMARY KEY,
  name TEXT,
  notify TEXT,
  verified_name TEXT,
  saved INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  chat_jid TEXT NOT NULL,
  id TEXT NOT NULL,
  remote_jid TEXT NOT NULL,
  participant TEXT,
  from_me INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  text TEXT,
  text_hash TEXT,
  biz_name TEXT,
  live INTEGER NOT NULL DEFAULT 0,
  rule_category TEXT,
  rule_score REAL,
  rule_reason TEXT,
  ai_status TEXT NOT NULL DEFAULT 'off',
  ai_attempts INTEGER NOT NULL DEFAULT 0,
  ai_category TEXT,
  ai_confidence REAL,
  ai_reason TEXT,
  ai_brand TEXT,
  category TEXT,
  confidence REAL,
  reason TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  stored_at INTEGER NOT NULL,
  PRIMARY KEY (chat_jid, id)
);
CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages(chat_jid, ts DESC);
CREATE INDEX IF NOT EXISTS idx_messages_ai ON messages(ai_status);
CREATE INDEX IF NOT EXISTS idx_messages_stored ON messages(stored_at);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('sender','name','keyword')),
  pattern TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('keep','archive','review')),
  created_at INTEGER NOT NULL,
  UNIQUE(kind, pattern)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_jid TEXT NOT NULL,
  chat_name TEXT,
  action TEXT NOT NULL,
  source TEXT NOT NULL,
  reason TEXT,
  batch_id TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_active ON actions(chat_jid, action) WHERE status IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_actions_batch ON actions(batch_id);

CREATE TABLE IF NOT EXISTS ai_cache (
  text_hash TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  confidence REAL NOT NULL,
  brand TEXT,
  reason TEXT,
  recommended_action TEXT,
  model TEXT,
  created_at INTEGER NOT NULL
);
`

/** Columns added after the first release. */
const ADDED_COLUMNS: [table: string, column: string, type: string][] = [
  ['messages', 'msg_type', 'TEXT'],
  ['chats', 'name_checked_at', 'INTEGER'],
  ['chats', 'anchor_id', 'TEXT'],
  ['chats', 'anchor_remote_jid', 'TEXT'],
  ['chats', 'anchor_participant', 'TEXT'],
  ['chats', 'anchor_from_me', 'INTEGER'],
  ['chats', 'anchor_ts', 'INTEGER'],
]

function migrate(db: DB) {
  for (const [table, column, type] of ADDED_COLUMNS) {
    const cols = db.pragma(`table_info(${table})`) as { name: string }[]
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
}

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)
  migrate(db)
  return db
}

export function getJson<T>(db: DB, key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  if (!row) return fallback
  try {
    return JSON.parse(row.value) as T
  } catch {
    return fallback
  }
}

export function setJson(db: DB, key: string, value: unknown): void {
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}
