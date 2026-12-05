/**
 * The session-weather archive: every raw weather response the live recorder
 * fetched, and every minute row it derived, in one SQLite file.
 *
 * It follows the operational archive's design (scripts/lib/archive-v2.mjs,
 * data/schema/archive-v2.sql): one immutable row per distinct payload, deduped
 * by SHA-256 per endpoint, referenced from a probe row per fetch. It is a
 * separate file from data/live/brycecast.sqlite on purpose: the recorder never
 * opens the live runner's database, and a weather fault can never block a
 * timing write.
 *
 *   weather_payload_versions  one row per distinct raw response (gzip)
 *   weather_probes            one row per fetch: when, how long, what came back
 *   weather_sessions          one row per recorded session: its plan and state
 *   weather_minutes           the current minute row per session minute
 *   weather_minute_history    every earlier value of a row the recorder rewrote,
 *                             so what the site showed live is never lost when a
 *                             late airport report or a held-value run changes it
 *
 * Default location data/live/weather-minute/ (git-ignored, beside the live
 * runner's files). BRYCECAST_WEATHER_MINUTE_DIR moves the whole directory;
 * BRYCECAST_WEATHER_SQLITE_PATH moves only the database.
 */

import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';

export const WEATHER_ARCHIVE_SCHEMA_VERSION = 1;

export const weatherMinutePaths = (root, env = process.env) => {
  const dir = env.BRYCECAST_WEATHER_MINUTE_DIR || join(root, 'data/live/weather-minute');
  return {
    dir,
    sqlitePath: env.BRYCECAST_WEATHER_SQLITE_PATH || join(dir, 'weather-minute.sqlite'),
    liveDir: join(dir, 'live'),
    recordedDir: join(dir, 'recorded'),
    nowPath: join(dir, 'now.json'),
    statusPath: join(dir, 'weather-recorder-status.json'),
    eventsPath: join(dir, 'weather-recorder-events.jsonl'),
    lockPath: join(dir, 'weather-recorder.lock')
  };
};

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

export const createWeatherSchema = (db) => {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS archive_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS weather_payload_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      payload_gz BLOB NOT NULL,
      payload_bytes INTEGER NOT NULL,
      content_type TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      seen_count INTEGER NOT NULL DEFAULT 1,
      UNIQUE(endpoint_id, content_hash)
    );
    CREATE TABLE IF NOT EXISTS weather_probes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_key TEXT,
      venue_key TEXT,
      endpoint_id TEXT NOT NULL,
      station TEXT,
      url TEXT,
      requested_at TEXT NOT NULL,
      fetched_at TEXT NOT NULL,
      ok INTEGER NOT NULL,
      http_status INTEGER,
      bytes INTEGER,
      latency_ms INTEGER,
      payload_version_id INTEGER REFERENCES weather_payload_versions(id),
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS weather_probes_endpoint ON weather_probes(endpoint_id, fetched_at);
    CREATE INDEX IF NOT EXISTS weather_probes_venue ON weather_probes(venue_key, endpoint_id, fetched_at);
    CREATE TABLE IF NOT EXISTS weather_sessions (
      session_key TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      track_id TEXT,
      venue_key TEXT,
      plan_json TEXT NOT NULL,
      state TEXT NOT NULL,
      rows_start INTEGER,
      rows_end INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      recorded_at TEXT
    );
    CREATE TABLE IF NOT EXISTS weather_minutes (
      session_key TEXT NOT NULL,
      minute INTEGER NOT NULL,
      t TEXT NOT NULL,
      row_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      first_written_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (session_key, minute)
    );
    CREATE TABLE IF NOT EXISTS weather_minute_history (
      session_key TEXT NOT NULL,
      minute INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      row_json TEXT NOT NULL,
      replaced_at TEXT NOT NULL,
      PRIMARY KEY (session_key, minute, revision)
    );
  `);
  db.prepare(`INSERT INTO archive_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO NOTHING`).run(String(WEATHER_ARCHIVE_SCHEMA_VERSION));
};

/**
 * Open (and create) the archive. `readOnly` opens an existing file without
 * creating or migrating anything: the post-race job reads the production
 * recorder's archive this way and never writes to it.
 */
export const openWeatherArchive = (sqlitePath, { readOnly = false } = {}) => {
  if (!readOnly) mkdirSync(dirname(sqlitePath), { recursive: true });
  const db = new DatabaseSync(sqlitePath, readOnly ? { readOnly: true } : {});
  if (!readOnly) createWeatherSchema(db);
  else db.exec('PRAGMA query_only = ON;');

  const statements = readOnly
    ? {}
    : {
        findPayload: db.prepare('SELECT id FROM weather_payload_versions WHERE endpoint_id = ? AND content_hash = ?'),
        touchPayload: db.prepare('UPDATE weather_payload_versions SET last_seen_at = ?, seen_count = seen_count + 1 WHERE id = ?'),
        insertPayload: db.prepare(
          `INSERT INTO weather_payload_versions(endpoint_id, content_hash, payload_gz, payload_bytes, content_type, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ),
        insertProbe: db.prepare(
          `INSERT INTO weather_probes(session_key, venue_key, endpoint_id, station, url, requested_at, fetched_at, ok, http_status, bytes, latency_ms, payload_version_id, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        upsertSession: db.prepare(
          `INSERT INTO weather_sessions(session_key, session_id, track_id, venue_key, plan_json, state, rows_start, rows_end, created_at, updated_at, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_key) DO UPDATE SET plan_json = excluded.plan_json, state = excluded.state, rows_start = excluded.rows_start,
             rows_end = excluded.rows_end, updated_at = excluded.updated_at, recorded_at = COALESCE(excluded.recorded_at, weather_sessions.recorded_at),
             track_id = excluded.track_id, venue_key = excluded.venue_key`
        ),
        getMinute: db.prepare('SELECT row_json, revision FROM weather_minutes WHERE session_key = ? AND minute = ?'),
        insertMinute: db.prepare(
          `INSERT INTO weather_minutes(session_key, minute, t, row_json, revision, first_written_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`
        ),
        updateMinute: db.prepare('UPDATE weather_minutes SET row_json = ?, revision = ?, updated_at = ? WHERE session_key = ? AND minute = ?'),
        insertHistory: db.prepare(
          'INSERT OR IGNORE INTO weather_minute_history(session_key, minute, revision, row_json, replaced_at) VALUES (?, ?, ?, ?, ?)'
        )
      };

  const storePayload = ({ endpointId, text, contentType = null, at }) => {
    const hash = sha256(text);
    const found = statements.findPayload.get(endpointId, hash);
    if (found) {
      statements.touchPayload.run(at, found.id);
      return { id: Number(found.id), hash, duplicate: true };
    }
    const result = statements.insertPayload.run(endpointId, hash, gzipSync(Buffer.from(text, 'utf8')), Buffer.byteLength(text, 'utf8'), contentType, at, at);
    return { id: Number(result.lastInsertRowid), hash, duplicate: false };
  };

  /** Record one fetch: its probe row always, its payload when there is one. */
  const recordFetch = ({ sessionKey = null, venueKey = null, endpointId, station = null, url = null, requestedAt, fetchedAt, ok, httpStatus = null, text = null, contentType = null, latencyMs = null, note = null }) => {
    let payloadVersionId = null;
    let duplicate = false;
    if (typeof text === 'string' && text.length) {
      const stored = storePayload({ endpointId, text, contentType, at: fetchedAt });
      payloadVersionId = stored.id;
      duplicate = stored.duplicate;
    }
    statements.insertProbe.run(sessionKey, venueKey, endpointId, station, url, requestedAt, fetchedAt, ok ? 1 : 0, httpStatus, typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : null, latencyMs, payloadVersionId, note);
    return { payloadVersionId, duplicate };
  };

  /** Every stored payload of an endpoint (optionally only those a venue's probes
   *  fetched), oldest first, each with the time it was first fetched. */
  const payloadsFor = ({ endpointId, venueKey = null }) => {
    const rows = db
      .prepare(
        `SELECT v.id, v.payload_gz, v.content_type, MIN(p.fetched_at) AS fetched_at
           FROM weather_payload_versions v JOIN weather_probes p ON p.payload_version_id = v.id
          WHERE v.endpoint_id = ? ${venueKey ? 'AND p.venue_key = ?' : ''}
          GROUP BY v.id ORDER BY fetched_at, v.id`
      )
      .all(...(venueKey ? [endpointId, venueKey] : [endpointId]));
    return rows.map((row) => ({ id: Number(row.id), fetchedAt: row.fetched_at, contentType: row.content_type, text: gunzipSync(row.payload_gz).toString('utf8') }));
  };

  const lastProbe = ({ endpointId, venueKey = null, okOnly = true }) =>
    db
      .prepare(
        `SELECT * FROM weather_probes WHERE endpoint_id = ? ${venueKey ? 'AND venue_key = ?' : ''} ${okOnly ? 'AND ok = 1' : ''} ORDER BY fetched_at DESC, id DESC LIMIT 1`
      )
      .get(...(venueKey ? [endpointId, venueKey] : [endpointId])) ?? null;

  const upsertSession = ({ sessionKey, sessionId, trackId, venueKey, plan, state, rowsStart, rowsEnd, at, recordedAt = null }) => {
    statements.upsertSession.run(sessionKey, sessionId, trackId, venueKey, JSON.stringify(plan), state, rowsStart, rowsEnd, at, at, recordedAt);
  };

  const getSession = (sessionKey) => {
    const row = db.prepare('SELECT * FROM weather_sessions WHERE session_key = ?').get(sessionKey);
    return row ? { ...row, plan: JSON.parse(row.plan_json) } : null;
  };

  const listSessions = () => db.prepare('SELECT * FROM weather_sessions ORDER BY rows_start').all().map((row) => ({ ...row, plan: JSON.parse(row.plan_json) }));

  /**
   * Upsert minute rows. A row whose content is unchanged is left alone; a
   * changed row bumps its revision and its previous value goes to history.
   * Returns counts.
   */
  const writeMinutes = (sessionKey, rows, at) => {
    let inserted = 0;
    let updated = 0;
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        const minute = row._?.minute ?? row.minute;
        const json = JSON.stringify(row);
        const prior = statements.getMinute.get(sessionKey, minute);
        if (!prior) {
          statements.insertMinute.run(sessionKey, minute, row.t, json, at, at);
          inserted += 1;
        } else if (prior.row_json !== json) {
          statements.insertHistory.run(sessionKey, minute, Number(prior.revision), prior.row_json, at);
          statements.updateMinute.run(json, Number(prior.revision) + 1, at, sessionKey, minute);
          updated += 1;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { inserted, updated };
  };

  const minutesFor = (sessionKey) =>
    db
      .prepare('SELECT minute, row_json, revision FROM weather_minutes WHERE session_key = ? ORDER BY minute')
      .all(sessionKey)
      .map((row) => ({ ...JSON.parse(row.row_json), _revision: Number(row.revision) }));

  const historyCount = (sessionKey) => Number(db.prepare('SELECT COUNT(*) AS n FROM weather_minute_history WHERE session_key = ?').get(sessionKey).n);

  return { db, recordFetch, payloadsFor, lastProbe, upsertSession, getSession, listSessions, writeMinutes, minutesFor, historyCount, close: () => db.close() };
};
