// Database SQLite (modulo node:sqlite integrato in Node >= 22.13, nessuna dipendenza nativa).
// Su Railway il file sta sul volume montato in /data, così sopravvive ai deploy.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.DB_PATH || (fs.existsSync('/data') ? '/data/health.db' : './data/health.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Un campione Apple Health: una metrica in un istante (o un aggregato giornaliero).
  CREATE TABLE IF NOT EXISTS health_samples (
    metric   TEXT NOT NULL,
    ts       TEXT NOT NULL,          -- ISO 8601 (ora locale con offset se disponibile)
    day      TEXT NOT NULL,          -- YYYY-MM-DD (giorno locale del campione)
    value    REAL,
    unit     TEXT,
    source   TEXT NOT NULL DEFAULT '',
    extra    TEXT,                   -- JSON con campi aggiuntivi (min/max, fasi del sonno, ...)
    received_at TEXT NOT NULL,
    PRIMARY KEY (metric, ts, source)
  );
  CREATE INDEX IF NOT EXISTS idx_samples_metric_day ON health_samples(metric, day);

  CREATE TABLE IF NOT EXISTS health_workouts (
    id       TEXT PRIMARY KEY,
    name     TEXT,
    start    TEXT NOT NULL,
    end      TEXT,
    day      TEXT NOT NULL,
    duration_min REAL,
    energy_kcal  REAL,
    distance_km  REAL,
    avg_hr   REAL,
    max_hr   REAL,
    extra    TEXT,
    received_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workouts_day ON health_workouts(day);
`);

export function kvGet(key) {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : null;
}

export function kvSet(key, value) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

export function kvDelete(key) {
  db.prepare('DELETE FROM kv WHERE key = ?').run(key);
}
