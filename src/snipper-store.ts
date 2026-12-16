import { DatabaseSync } from 'node:sqlite';
import { defaults, validateStrategy, type Strategy } from './snipper-rules.js';

export function openStrategyStore(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS snipper_rules(profile TEXT PRIMARY KEY, config TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snipper_attempts(
      opportunity TEXT PRIMARY KEY, profile TEXT, wallet TEXT, created INTEGER, signature TEXT UNIQUE,
      height TEXT, fleet TEXT, days INTEGER, rate REAL, status TEXT, elapsed INTEGER
    );
    CREATE INDEX IF NOT EXISTS snipper_daily ON snipper_attempts(profile, created);
    CREATE TABLE IF NOT EXISTS snipper_feed(id INTEGER PRIMARY KEY, leader TEXT, expires INTEGER, online INTEGER);
    INSERT OR IGNORE INTO snipper_feed VALUES (1,'',0,0);
    CREATE TABLE IF NOT EXISTS snipper_market(
      address TEXT PRIMARY KEY, slot INTEGER, data TEXT, changed INTEGER, revision INTEGER);
    CREATE INDEX IF NOT EXISTS snipper_revision ON snipper_market(revision);
  `);
  return db;
}

export function strategyFor(db: DatabaseSync, profile: string) {
  const row = db.prepare('SELECT config FROM snipper_rules WHERE profile=?').get(profile);
  return row ? validateStrategy(JSON.parse(String(row.config))) : structuredClone(defaults);
}

export function saveStrategy(db: DatabaseSync, profile: string, value: Strategy) {
  const config = validateStrategy(value);
  db.prepare('INSERT OR REPLACE INTO snipper_rules VALUES (?,?)').run(profile, JSON.stringify(config));
  return config;
}

export interface Attempt {
  opportunity: string; profile: string; wallet: string; signature: string; height: bigint;
  fleet: string; days: number; rate: number; elapsed: number;
}

// A single SQLite write serializes all instances, including the rolling quota check.
// Pending signatures occupy a slot until confirmed failure or proven expiry.
export function claim(db: DatabaseSync, attempt: Attempt, limit: number, now = Date.now()) {
  const a = attempt;
  return db.prepare(`INSERT OR IGNORE INTO snipper_attempts
    SELECT ?,?,?,?,?,?,?,?,?,'Pending',? WHERE
    (SELECT COUNT(*) FROM snipper_attempts WHERE profile=? AND
      (status='Pending' OR (status='Rented' AND created>?))) < ?`)
    .run(a.opportunity, a.profile, a.wallet, now, a.signature, String(a.height), a.fleet, a.days, a.rate,
      a.elapsed, a.profile, now - 86400000, limit).changes === 1;
}

export function recentAttempts(db: DatabaseSync, profile: string) {
  return db.prepare(`SELECT fleet, days, rate, status, elapsed, signature, created FROM snipper_attempts
    WHERE profile=? ORDER BY created DESC LIMIT 20`).all(profile);
}
