'use strict';

/**
 * Ingestion pipeline: the core loop of the tool.
 *
 *   ids.txt/textarea  ->  normalize & dedupe
 *                    ->  plan (diff against cache: new / upgrade / cached / retry-failed)
 *                    ->  fetch with a polite worker pool
 *                    ->  commit each app in ONE transaction (checkpoint per app)
 *
 * "No mix-ups at scale" is enforced structurally: every row is keyed by app_id,
 * and a single SQLite transaction writes the app + reviews + assets atomically.
 * A crash at item 47,000 resumes at item 47,000 on the next run.
 */

const path = require('path');
const { Db, isoNow } = require('./db');
const { AssetStore } = require('./assets');
const { Scraper, ScrapeError, LEVELS } = require('./scraper');
const { parseIds, parseInstallFloor } = require('./normalize');

const ROOT = path.join(__dirname, '..');

/** Decode the handful of HTML entities Play puts in title/summary/description text. */
function decodeEntities(s) {
  if (typeof s !== 'string') return s;
  const AMP = '\u0026';
  const named = { amp: AMP, lt: '<', gt: '>', quot: '"', nbsp: ' ' };
  return s.replace(new RegExp(AMP + '(amp|lt|gt|quot|nbsp|#0?39);', 'g'), (m, name) => {
    if (name === '#39' || name === '#039') return "'";
    return named[name] ?? m;
  });
}

const DEFAULT_FLAGS = {
  level: 'standard',
  reviews: 10,
  assets: true,
  maxScreens: 4,
  maxDevApps: 30,
  concurrency: 4,
  country: 'us',
  lang: 'en',
  force: false,
  retryFailed: false,
  refreshOlderThanDays: 0,
  limit: 0,
  dataDir: path.join(ROOT, 'data'),
};

class Pipeline {
  constructor(flags = {}) {
    this.flags = { ...DEFAULT_FLAGS, ...flags };
    if (!LEVELS[this.flags.level]) throw new Error(`invalid level: ${this.flags.level}`);
    this.flags.concurrency = Math.max(1, Math.min(16, this.flags.concurrency | 0 || 4));
    if (this.flags.reviews < 0) this.flags.reviews = 0;

    this.db = new Db(path.join(this.flags.dataDir, 'cache.db'));
    this.store = new AssetStore(path.join(this.flags.dataDir, 'assets'));
    this.scraper = new Scraper(this.flags);
    this.active = null;
  }

  /** Live status for the API/UI (matches the /api/pipeline contract). */
  status() {
    if (!this.active) return { running: false, last_run: this.db.lastRun() };
    return { running: true, ...this.active };
  }

  isRunning() {
    return !!this.active;
  }

  // ---------------------------------------------------------------- planning

  _planAction(row, targetLevel) {
    const f = this.flags;
    if (!row) return 'new';
    if (row.status !== 'ok') return f.retryFailed ? 'fetch' : 'skip';
    if (f.force) return 'fetch';
    if (f.refreshOlderThanDays > 0 && row.last_fetched_at) {
      const ageDays = (Date.now() - Date.parse(row.last_fetched_at)) / 86_400_000;
      if (ageDays > f.refreshOlderThanDays) return 'fetch';
    }
    if ((LEVELS[row.level] || 1) < targetLevel) return 'upgrade';
    return 'skip';
  }

  /** One batch SQL query per run — never per id. Returns the ordered work plan. */
  _planRows(ids) {
    const targetLevel = LEVELS[this.flags.level];
    const meta = this.db.getMetaRows(ids);
    return ids.map((appId) => {
      const row = meta.get(appId);
      return { appId, row, action: this._planAction(row, targetLevel) };
    });
  }

  /** Dry plan: bucket counts without touching the network. */
  plan(input) {
    const { ids, invalid } = parseIds(input);
    const planned = this._planRows(ids);
    const buckets = { new: [], refetch: [], upgrade: [], cached: [], skipped_failed: [] };
    for (const p of planned) {
      if (p.action === 'new') buckets.new.push(p.appId);
      else if (p.action === 'fetch') buckets.refetch.push(p.appId);
      else if (p.action === 'upgrade') buckets.upgrade.push(p.appId);
      else if (p.row.status !== 'ok') buckets.skipped_failed.push(p.appId);
      else buckets.cached.push(p.appId);
    }
    return { ids, invalid, buckets, level: this.flags.level };
  }

  // ---------------------------------------------------------------- mapping

  _mapDetail(detail, existing) {
    const categories = Array.isArray(detail.categories) ? detail.categories : [];
    return {
      app_id: detail.appId,
      status: 'ok',
      error: null,
      level: 'basic',
      first_seen_at: (existing && existing.first_seen_at) || isoNow(),
      last_fetched_at: isoNow(),
      title: decodeEntities(detail.title ?? null),
      summary: decodeEntities(detail.summary ?? null),
      description: decodeEntities(detail.description ?? null),
      developer: decodeEntities(detail.developer) ?? null,
      developer_id: detail.developerId ?? null,
      developer_internal_id: detail.developerInternalID ?? null,
      category: detail.genre || (categories[0] && categories[0].name) || null,
      genre_id: detail.genreId ?? null,
      installs_raw: detail.installs ?? null,
      installs_floor: detail.minInstalls ?? parseInstallFloor(detail.installs) ?? null,
      installs_max: detail.maxInstalls ?? null,
      rating: typeof detail.score === 'number' ? detail.score : null,
      score_text: detail.scoreText ?? null,
      ratings_count: detail.ratings ?? null,
      reviews_count: detail.reviews ?? null,
      histogram: detail.histogram ? JSON.stringify(detail.histogram) : null,
      version: detail.version ?? null,
      size: detail.size ?? null,
      android_version_text: detail.androidVersionText ?? null,
      content_rating: detail.contentRating ?? null,
      content_rating_desc: detail.contentRatingDescription ?? null,
      free: detail.free === false ? 0 : 1,
      price: typeof detail.price === 'number' ? detail.price : null,
      price_text: detail.priceText ?? null,
      iap_range: detail.IAPRange ?? null,
      ads: detail.adSupported ? 1 : 0,
      released: detail.released ?? null,
      updated_at: detail.updated ? new Date(detail.updated).toISOString() : null,
      icon_url: detail.icon ?? null,
      header_image_url: detail.headerImage ?? null,
      url: detail.url ?? null,
      screenshots_count: Array.isArray(detail.screenshots) ? detail.screenshots.length : 0,
      reviews_stored: 0,
      dev_apps: (existing && existing.dev_apps) || null,
      dev_apps_error: (existing && existing.dev_apps_error) || null,
      data: JSON.stringify(detail),
    };
  }

  _mapReviews(list) {
    return (list || []).map((r) => ({
      review_id: r.id ?? null,
      author: r.userName ?? null,
      score: r.score ?? null,
      date: r.date ? new Date(r.date).toISOString() : null,
      thumbs_up: r.thumbsUp ?? 0,
      title: r.title ?? null,
      text: r.text ?? null,
      reply_date: r.replyDate ? new Date(r.replyDate).toISOString() : null,
      reply_text: r.replyText ?? null,
    })).filter((r) => r.review_id);
  }

  _mapDevApps(list) {
    const out = [];
    for (const d of list || []) {
      if (!d || !d.appId) continue;
      out.push({
        app_id: d.appId,
        title: d.title ?? null,
        developer: d.developer ?? null,
        icon: d.icon ?? null,
        score: typeof d.score === 'number' ? d.score : null,
      });
      if (out.length >= this.flags.maxDevApps) break;
    }
    return out;
  }

  /**
   * Reviews + assets (+ developer catalog when full).
   * - Review scrape failure blocks the level upgrade (self-heals on next run).
   * - Individual image download failures are tolerated: the URL row is kept with
   *   a null local_path and the UI falls back to the original URL.
   */
  async _fetchExtras(appId, raw, targetLevel, log) {
    const out = { reviews: [], reviewError: null, assets: [], devApps: null, devError: null };
    const f = this.flags;

    if (f.reviews > 0 && targetLevel >= LEVELS.standard) {
      try {
        const res = await this.scraper.reviews(appId, f.reviews);
        out.reviews = this._mapReviews(res && res.data);
      } catch (e) {
        out.reviewError = e.message;
        log && log({ type: 'warn', message: e.message });
      }
    }

    if (targetLevel >= LEVELS.standard) {
      const icon = raw.icon || null;
      const header = raw.headerImage || null;
      const shots = Array.isArray(raw.screenshots) ? raw.screenshots.slice(0, Math.max(0, f.maxScreens)) : [];
      const desired = [];
      if (icon) desired.push({ kind: 'icon', url: icon });
      if (header) desired.push({ kind: 'header', url: header });
      for (const s of shots) desired.push({ kind: 'screenshot', url: s });

      if (f.assets && desired.length) {
        const results = await this.store.downloadMany(desired);
        const byUrl = new Map(results.map((r) => [r.url, r]));
        for (const d of desired) {
          const r = byUrl.get(d.url);
          out.assets.push(r && r.local_path
            ? { kind: d.kind, url: d.url, local_path: r.local_path, bytes: r.bytes }
            : { kind: d.kind, url: d.url, local_path: null, bytes: null });
        }
        for (const r of results) {
          if (r.error) log && log({ type: 'asset-error', message: r.error });
        }
      } else {
        for (const d of desired) out.assets.push({ kind: d.kind, url: d.url, local_path: null, bytes: null });
      }
    }

    if (targetLevel >= LEVELS.full) {
      const devId = raw.developerId || null;
      if (devId) {
        try {
          const dev = await this.scraper.developer(devId, f.maxDevApps);
          out.devApps = this._mapDevApps(dev);
          if (!out.devApps.length) out.devError = 'developer catalog empty';
        } catch (e) {
          out.devError = e.message;
          log && log({ type: 'warn', message: e.message });
        }
      } else {
        out.devError = 'developer id unavailable';
      }
    }
    return out;
  }

  _achievedLevel(targetLevel, extras) {
    let achieved = 'basic';
    if (targetLevel >= LEVELS.standard) achieved = extras.reviewError ? 'basic' : 'standard';
    if (targetLevel >= LEVELS.full && !extras.reviewError && !extras.devError) achieved = 'full';
    return achieved;
  }

  // ---------------------------------------------------------------- processing

  async _processNewOrRefetch(appId, targetLevel, log) {
    const existing = this.db.getApp(appId);
    let detail;
    try {
      detail = await this.scraper.app(appId);
    } catch (e) {
      this._recordFailure(appId, existing, e);
      throw e;
    }
    const row = this._mapDetail(detail, existing);
    const extras = await this._fetchExtras(appId, detail, targetLevel, log);
    let achieved = this._achievedLevel(targetLevel, extras);
    const shots = extras.assets.filter((a) => a.kind === 'screenshot').length;
    // a refresh at a lower level must never throw away knowledge we already have
    if (existing && existing.status === 'ok') {
      if ((LEVELS[existing.level] || 1) > LEVELS[achieved]) achieved = existing.level;
    }
    this.db.tx(() => {
      this.db.upsertApp({
        ...row,
        level: achieved,
        reviews_stored: Math.max(extras.reviews.length, (existing && existing.reviews_stored) || 0),
        screenshots_count: Math.max(shots, (existing && existing.screenshots_count) || 0),
        ...(extras.devApps ? { dev_apps: JSON.stringify(extras.devApps) } : {}),
        ...(extras.devError ? { dev_apps_error: extras.devError } : {}),
      });
      if (extras.reviews.length) this.db.replaceReviews(appId, extras.reviews);
      if (extras.assets.length) this.db.upsertAssets(appId, extras.assets);
    });
    return 'added';
  }

  async _processUpgrade(appId, targetLevel, log) {
    const full = this.db.getApp(appId);
    // no raw doc (e.g. legacy row) -> just refetch everything
    if (!full || !full.data) return this._processNewOrRefetch(appId, targetLevel, log);
    const extras = await this._fetchExtras(appId, full.data, targetLevel, log);
    const achieved = this._achievedLevel(targetLevel, extras);
    const shots = extras.assets.length
      ? extras.assets.filter((a) => a.kind === 'screenshot').length
      : full.screenshots_count;
    this.db.tx(() => {
      this.db.upsertApp({
        app_id: appId,
        level: achieved,
        last_fetched_at: isoNow(),
        reviews_stored: Math.max(extras.reviews.length, full.reviews_stored || 0),
        screenshots_count: Math.max(shots, full.screenshots_count || 0),
        ...(extras.devApps ? { dev_apps: JSON.stringify(extras.devApps) } : {}),
        ...(extras.devError ? { dev_apps_error: extras.devError } : {}),
      });
      if (extras.reviews.length) this.db.replaceReviews(appId, extras.reviews);
      if (extras.assets.length) this.db.upsertAssets(appId, extras.assets);
    });
    return 'upgraded';
  }

  _recordFailure(appId, existing, e) {
    const kind = e instanceof ScrapeError ? e.kind : 'error';
    this.db.tx(() => this.db.upsertApp({
      app_id: appId,
      status: kind,
      error: String(e.message || e).slice(0, 500),
      first_seen_at: (existing && existing.first_seen_at) || isoNow(),
      last_fetched_at: isoNow(),
      level: (existing && existing.level) || 'basic',
    }));
  }

  // ---------------------------------------------------------------- run loop

  /**
   * @param {object} opts
   * @param {string|string[]} opts.ids  raw ids (text blob or list)
   * @param {string} [opts.source]      provenance label: 'ids.txt' | 'cli' | 'ui' ...
   * @param {function} [opts.log]       progress sink
   */
  async run(opts) {
    if (this.active) throw new Error('pipeline already running');
    const log = opts.log || (() => {});
    const targetLevel = LEVELS[this.flags.level];

    const { ids, invalid } = parseIds(opts.ids);
    const planned = this._planRows(ids);
    let queue = planned.filter((p) => p.action !== 'skip');
    const cached = planned.filter((p) => p.action === 'skip').length;
    const skippedFailed = planned.filter((p) => p.action === 'skip' && p.row.status !== 'ok').length;

    let limited = 0;
    if (this.flags.limit > 0 && queue.length > this.flags.limit) {
      limited = queue.length - this.flags.limit;
      queue = queue.slice(0, this.flags.limit);
    }

    const runId = this.db.startRun({
      started_at: isoNow(),
      source: opts.source || 'manual',
      level: this.flags.level,
      country: this.flags.country,
      lang: this.flags.lang,
      total: ids.length,
    });

    this.active = {
      run_id: runId,
      source: opts.source || 'manual',
      level: this.flags.level,
      total: queue.length,
      processed: 0,
      ok: 0,
      failed: 0,
      cached: cached + limited,
      upgraded: 0,
      added: 0,
      current_app: null,
      started_at: isoNow(),
    };

    const counters = { added: 0, upgraded: 0, cached: cached + limited, failed: 0 };
    let idx = 0;
    const started = Date.now();

    const worker = async () => {
      for (;;) {
        const i = idx++;
        if (i >= queue.length) return;
        const item = queue[i];
        this.active.current_app = item.appId;
        try {
          if (item.action === 'upgrade') {
            await this._processUpgrade(item.appId, targetLevel, log);
            counters.upgraded++;
            this.active.upgraded++;
          } else {
            await this._processNewOrRefetch(item.appId, targetLevel, log);
            counters.added++;
            this.active.added++;
          }
          this.active.ok = this.active.added + this.active.upgraded;
          log({ type: 'item', appId: item.appId, outcome: 'ok', processed: this.active.processed + 1, total: queue.length });
        } catch (e) {
          counters.failed++;
          this.active.failed++;
          log({ type: 'item', appId: item.appId, outcome: 'failed', message: e.message, processed: this.active.processed + 1, total: queue.length });
        }
        this.active.processed++;
      }
    };

    try {
      if (queue.length) {
        await Promise.all(Array.from({ length: Math.min(this.flags.concurrency, queue.length) }, () => worker()));
      }
    } finally {
      this.db.finishRun(runId, { ...counters, invalid: invalid.length });
      this.active = null;
    }

    return {
      ok: true,
      run_id: runId,
      level: this.flags.level,
      total: ids.length,
      queued: queue.length,
      added: counters.added,
      upgraded: counters.upgraded,
      cached: counters.cached,
      skipped_failed: skippedFailed,
      failed: counters.failed,
      invalid: invalid.length,
      invalid_examples: invalid.slice(0, 5),
      limited,
      duration_ms: Date.now() - started,
    };
  }

  _lastTitle(appId) {
    try {
      const r = this.db.db.prepare('SELECT title FROM apps WHERE app_id = ?').get(appId);
      return r ? r.title : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- api glue

  /** Full detail for one app (matches GET /api/apps/:id). */
  detail(appId) {
    const row = this.db.getApp(appId);
    if (!row) return null;
    const { data, ...rest } = row;
    const reviews = this.db.getReviews(appId);
    const assets = this.db.getAssets(appId);
    const iconPath = (assets.find((a) => a.kind === 'icon' && a.local_path) || {}).local_path || null;
    return {
      ...rest,
      // contract-level names (the row reads these; installs_* kept for compat)
      downloads_raw: row.installs_raw ?? null,
      downloads_floor: row.installs_floor ?? null,
      downloads_max: row.installs_max ?? null,
      contains_ads: !!row.ads,
      offer_iap: !!row.iap_range,
      icon_path: iconPath,
      developer_email: (data && data.developerEmail) || null,
      developer_website: (data && data.developerWebsite) || null,
      developer_address: (data && data.developerAddress) || null,
      video: (data && data.video) || null,
      video_image: (data && data.videoImage) || null,
      raw: data || null,
      reviews,
      assets,
    };
  }
}

module.exports = { Pipeline, DEFAULT_FLAGS, ROOT };
