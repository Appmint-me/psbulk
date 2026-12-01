'use strict';

/**
 * SQLite storage layer.
 *
 * Driver strategy: prefer Node's built-in `node:sqlite` (Node >= 22.5) so the tool
 * has ZERO native compile dependencies; fall back to better-sqlite3 (installed as
 * an optionalDependency) when running on an older Node.
 *
 * Both drivers expose the same tiny surface we need: prepare().run/all/get + exec.
 */

const fs = require('fs');
const path = require('path');

/**
 * Resolve the rows we promote for sorting/filtering in one place,
 * so list/detail/export never drift apart.
 */
const PROMOTED_COLUMNS = [
  'app_id', 'status', 'error', 'level', 'first_seen_at', 'last_fetched_at',
  'title', 'summary', 'developer', 'developer_id', 'developer_internal_id',
  'category', 'genre_id', 'installs_raw', 'installs_floor', 'installs_max',
  'rating', 'score_text', 'ratings_count', 'reviews_count',
  'version', 'size', 'android_version_text',
  'content_rating', 'content_rating_desc',
  'free', 'price', 'price_text', 'iap_range', 'ads',
  'released', 'updated_at', 'icon_url', 'header_image_url', 'url',
  'screenshots_count', 'reviews_stored', 'dev_apps', 'dev_apps_error',
  'description',
];

const SORTABLE = new Set([
  'app_id', 'title', 'developer', 'category', 'installs_floor', 'rating',
  'ratings_count', 'reviews_count', 'version', 'updated_at', 'released',
  'first_seen_at', 'last_fetched_at',
]);

/**
 * Public row field aliases: the API contract exposes Play-ish names
 * (downloads_*) while the DB stores installs_* — translated at query time.
 */
const ROW_ALIASES = {
  installs_raw: 'downloads_raw',
  installs_floor: 'downloads_floor',
  installs_max: 'downloads_max',
};

function rowSelectList() {
  const cols = PROMOTED_COLUMNS.filter((c) => c !== 'description')
    .map((c) => (ROW_ALIASES[c] ? `${c} AS ${ROW_ALIASES[c]}` : c));
  // contract-level boolean flags derived from stored columns
  cols.push('ads AS contains_ads');
  cols.push('CASE WHEN iap_range IS NOT NULL THEN 1 ELSE 0 END AS offer_iap');
  return cols.join(', ');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS apps (
  app_id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'ok',
  error TEXT,
  level TEXT NOT NULL DEFAULT 'basic',
  first_seen_at TEXT NOT NULL,
  last_fetched_at TEXT,
  title TEXT,
  summary TEXT,
  description TEXT,
  developer TEXT,
  developer_id TEXT,
  developer_internal_id TEXT,
  category TEXT,
  genre_id TEXT,
  installs_raw TEXT,
  installs_floor INTEGER,
  installs_max INTEGER,
  rating REAL,
  score_text TEXT,
  ratings_count INTEGER,
  reviews_count INTEGER,
  histogram TEXT,
  version TEXT,
  size TEXT,
  android_version_text TEXT,
  content_rating TEXT,
  content_rating_desc TEXT,
  free INTEGER,
  price REAL,
  price_text TEXT,
  iap_range TEXT,
  ads INTEGER,
  released TEXT,
  updated_at TEXT,
  icon_url TEXT,
  header_image_url TEXT,
  url TEXT,
  screenshots_count INTEGER,
  reviews_stored INTEGER,
  dev_apps TEXT,
  dev_apps_error TEXT,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_apps_title ON apps(title);
CREATE INDEX IF NOT EXISTS idx_apps_developer ON apps(developer);
CREATE INDEX IF NOT EXISTS idx_apps_floor ON apps(installs_floor);
CREATE INDEX IF NOT EXISTS idx_apps_rating ON apps(rating);
CREATE INDEX IF NOT EXISTS idx_apps_category ON apps(category);
CREATE INDEX IF NOT EXISTS idx_apps_status ON apps(status);
CREATE TABLE IF NOT EXISTS reviews (
  app_id TEXT NOT NULL,
  review_id TEXT NOT NULL,
  author TEXT,
  score INTEGER,
  date TEXT,
  thumbs_up INTEGER,
  title TEXT,
  text TEXT,
  reply_date TEXT,
  reply_text TEXT,
  PRIMARY KEY (app_id, review_id)
);
CREATE TABLE IF NOT EXISTS assets (
  app_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  local_path TEXT,
  bytes INTEGER,
  PRIMARY KEY (app_id, kind, url)
);
CREATE TABLE IF NOT EXISTS runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  source TEXT,
  level TEXT,
  country TEXT,
  lang TEXT,
  total INTEGER,
  added INTEGER DEFAULT 0,
  upgraded INTEGER DEFAULT 0,
  cached INTEGER DEFAULT 0,
  failed INTEGER DEFAULT 0,
  invalid INTEGER DEFAULT 0
);
`;

function pickDriver() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    if (typeof DatabaseSync === 'function') {
      const probe = new DatabaseSync(':memory:');
      probe.exec('CREATE TABLE _probe(a)');
      probe.close();
      return {
        name: 'node:sqlite',
        open: (file) => new DatabaseSync(file),
      };
    }
  } catch {
    /* fall through */
  }
  try {
    const Better = require('better-sqlite3');
    return {
      name: 'better-sqlite3',
      open: (file) => new Better(file),
    };
  } catch {
    throw new Error(
      'No SQLite driver available: this tool needs Node >= 22.5 (built-in node:sqlite) ' +
      'or the better-sqlite3 npm package. Run: npm install'
    );
  }
}

const iso = () => new Date().toISOString();

class Db {
  constructor(file) {
    this.filePath = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.driver = pickDriver();
    this.db = this.driver.open(file);
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec('PRAGMA busy_timeout=5000;');
    this.db.exec('PRAGMA foreign_keys=ON;');
    this.db.exec(SCHEMA);
    this._setMeta('schema_version', '1');
    this._setMeta('driver', this.driver.name, true);
  }

  _setMeta(key, value, onlyIfAbsent) {
    if (onlyIfAbsent) {
      this.db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, String(value));
    } else {
      this.db.prepare(
        'INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
      ).run(key, String(value));
    }
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const out = fn();
      this.db.exec('COMMIT;');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK;'); } catch { /* already rolled back */ }
      throw e;
    }
  }

  // ---------- apps ----------

  /** Row fields not present here (histogram/data) are handled by dedicated methods. */
  upsertApp(fields) {
    // first_seen_at is NOT NULL and only ever set on INSERT (never updated):
    // default it so partial upserts (e.g. level upgrades) still satisfy the constraint.
    if (!('first_seen_at' in fields)) fields = { ...fields, first_seen_at: iso() };
    const cols = Object.keys(fields);
    const placeholders = cols.map(() => '?').join(', ');
    const updates = cols.filter((c) => c !== 'app_id' && c !== 'first_seen_at')
      .map((c) => `${c}=excluded.${c}`).join(', ');
    const sql = updates
      ? `INSERT INTO apps (${cols.join(', ')}) VALUES (${placeholders})
         ON CONFLICT(app_id) DO UPDATE SET ${updates}`
      : `INSERT OR IGNORE INTO apps (${cols.join(', ')}) VALUES (${placeholders})`;
    this.db.prepare(sql).run(...cols.map((c) => fields[c]));
  }

  getApp(appId) {
    const row = this.db.prepare('SELECT * FROM apps WHERE app_id = ?').get(appId);
    if (row) this._hydrate(row);
    return row || null;
  }

  getMetaRows(appIds) {
    const out = new Map();
    for (let i = 0; i < appIds.length; i += 500) {
      const chunk = appIds.slice(i, i + 500);
      const qs = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT app_id, status, level, last_fetched_at, title, category FROM apps WHERE app_id IN (${qs})`
      ).all(...chunk);
      for (const r of rows) out.set(r.app_id, r);
    }
    return out;
  }

  _hydrate(row) {
    row.free = !!row.free;
    row.ads = !!row.ads;
    row.histogram = row.histogram ? JSON.parse(row.histogram) : null;
    row.dev_apps = row.dev_apps ? JSON.parse(row.dev_apps) : null;
    row.data = row.data ? JSON.parse(row.data) : null;
  }

  pageApps(f) {
    const where = [];
    const args = [];
    if (f.query) {
      where.push('(title LIKE ? OR app_id LIKE ? OR developer LIKE ?)');
      const q = `%${f.query}%`;
      args.push(q, q, q);
    }
    if (f.status) { where.push('status = ?'); args.push(f.status); }
    if (f.category) { where.push('category = ?'); args.push(f.category); }
    if (f.min_downloads != null) { where.push('installs_floor >= ?'); args.push(f.min_downloads); }
    if (f.min_rating != null) { where.push('rating >= ?'); args.push(f.min_rating); }
    if (f.price === 'free') where.push('free = 1');
    if (f.price === 'paid') where.push('free = 0');
    if (f.ads === 'yes') where.push('ads = 1');
    if (f.ads === 'no') where.push('ads = 0');
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const sort = SORTABLE.has(f.sort) ? f.sort : 'last_fetched_at';
    const dir = f.dir === 'asc' ? 'ASC' : 'DESC';
    const perPage = Math.min(Math.max(1, f.per_page | 0), 500);
    const page = Math.max(1, f.page | 0);

    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM apps ${whereSql}`).get(...args).n;
    const rows = this.db.prepare(
      `SELECT ${rowSelectList()},
         (SELECT a.local_path FROM assets a
           WHERE a.app_id = apps.app_id AND a.kind = 'icon' AND a.local_path IS NOT NULL
           LIMIT 1) AS icon_path
       FROM apps ${whereSql}
       ORDER BY ${sort} ${dir}, app_id ASC
       LIMIT ? OFFSET ?`
    ).all(...args, perPage, (page - 1) * perPage);

    for (const r of rows) {
      r.free = !!r.free;
      r.contains_ads = !!r.contains_ads;
      r.offer_iap = !!r.offer_iap;
      r.dev_apps = null;
      r.dev_apps_error = null;
    }
    rows.forEach((r) => { delete r.dev_apps; delete r.dev_apps_error; });

    return { total, page, per_page: perPage, pages: Math.max(1, Math.ceil(total / perPage)), rows };
  }

  exportApps(f, cap = 100000) {
    const savedPerPage = f.per_page;
    const savedPage = f.page;
    const result = this.pageApps({ ...f, per_page: cap, page: 1 });
    f.per_page = savedPerPage;
    f.page = savedPage;
    return result.rows;
  }

  countByStatus() {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM apps GROUP BY status').all();
    const out = { ok: 0, error: 0, not_found: 0, blocked: 0 };
    for (const r of rows) out[r.status] = r.n;
    out.total = Object.values(out).reduce((a, b) => a + b, 0);
    return out;
  }

  // ---------- reviews ----------

  replaceReviews(appId, reviews) {
    this.db.prepare('DELETE FROM reviews WHERE app_id = ?').run(appId);
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO reviews
       (app_id, review_id, author, score, date, thumbs_up, title, text, reply_date, reply_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of reviews) {
      stmt.run(appId, r.review_id, r.author ?? null, r.score ?? null, r.date ?? null,
        r.thumbs_up ?? 0, r.title ?? null, r.text ?? null, r.reply_date ?? null, r.reply_text ?? null);
    }
  }

  getReviews(appId) {
    return this.db.prepare(
      `SELECT review_id, author, score, date, thumbs_up, title, text, reply_date, reply_text
       FROM reviews WHERE app_id = ? ORDER BY date DESC`
    ).all(appId);
  }

  // ---------- assets ----------

  upsertAssets(appId, assets) {
    const stmt = this.db.prepare(
      `INSERT INTO assets (app_id, kind, url, local_path, bytes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(app_id, kind, url) DO UPDATE SET local_path=excluded.local_path, bytes=excluded.bytes`
    );
    for (const a of assets) {
      stmt.run(appId, a.kind, a.url, a.local_path ?? null, a.bytes ?? null);
    }
  }

  getAssets(appId) {
    return this.db.prepare(
      'SELECT kind, url, local_path FROM assets WHERE app_id = ? ORDER BY kind, url'
    ).all(appId);
  }

  assetsBytes() {
    try {
      return this.db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM assets').get().n;
    } catch {
      return 0;
    }
  }

  // ---------- runs ----------

  startRun(meta) {
    const info = this.db.prepare(
      `INSERT INTO runs (started_at, source, level, country, lang, total)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(meta.started_at, meta.source, meta.level, meta.country, meta.lang, meta.total);
    // node:sqlite returns { changes, lastInsertRowid }; better-sqlite3 the same
    return Number(info.lastInsertRowid);
  }

  finishRun(runId, counts) {
    this.db.prepare(
      `UPDATE runs SET finished_at = ?, added = ?, upgraded = ?, cached = ?, failed = ?, invalid = ?
       WHERE run_id = ?`
    ).run(iso(), counts.added, counts.upgraded, counts.cached, counts.failed, counts.invalid, runId);
  }

  lastRun() {
    return this.db.prepare(
      `SELECT run_id, started_at, finished_at, source, level, country, lang,
              total, added, upgraded, cached, failed, invalid
       FROM runs ORDER BY run_id DESC LIMIT 1`
    ).get() || null;
  }

  listRuns(limit = 50) {
    return this.db.prepare(
      `SELECT run_id, started_at, finished_at, source, level, total,
              added, upgraded, cached, failed, invalid
       FROM runs ORDER BY run_id DESC LIMIT ?`
    ).all(limit);
  }

  // ---------- misc ----------

  categories() {
    return this.db.prepare(
      'SELECT category, COUNT(*) AS count FROM apps WHERE category IS NOT NULL GROUP BY category ORDER BY count DESC'
    ).all();
  }

  dbSizeBytes() {
    try { return fs.statSync(this.filePath).size; } catch { return 0; }
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

const isoNow = iso;
module.exports = { Db, PROMOTED_COLUMNS, SORTABLE, isoNow };
