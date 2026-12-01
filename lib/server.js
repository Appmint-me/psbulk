'use strict';

/**
 * HTTP server: JSON API over the cache + static assets + the web UI.
 * Deliberately dependency-free (node:http) so the whole tool stays light.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL } = require('url');
const { LEVELS } = require('./scraper');
const { SORTABLE } = require('./db');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

const CSV_COLUMNS = [
  'app_id', 'title', 'developer', 'category', 'downloads_raw', 'downloads_floor', 'downloads_max',
  'rating', 'ratings_count', 'reviews_count', 'version', 'size', 'android_version_text',
  'content_rating', 'free', 'price', 'price_text', 'iap_range', 'contains_ads', 'offer_iap', 'released', 'updated_at',
  'status', 'error', 'level', 'icon_url', 'url', 'screenshots_count', 'reviews_stored',
  'first_seen_at', 'last_fetched_at',
];

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(res.req && res.req.method === 'HEAD' ? undefined : body);
}

function csvEscape(v) {
  if (v == null) return '';
  const s = String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function argsFromQuery(q) {
  const num = (k) => {
    const v = q.get(k);
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const SORT_ALIASES = { downloads_floor: 'installs_floor' };
  return {
    query: q.get('query') || q.get('q') || '',
    sort: (() => {
      const s = q.get('sort') || 'last_fetched_at';
      return SORTABLE.has(s) ? s : (SORT_ALIASES[s] || 'last_fetched_at');
    })(),
    dir: q.get('dir') === 'asc' ? 'asc' : 'desc',
    page: num('page') ?? 1,
    per_page: num('per_page') ?? 50,
    status: q.get('status') || '',
    category: q.get('category') || '',
    min_downloads: num('min_downloads'),
    min_rating: num('min_rating'),
    price: q.get('price') || '',
    ads: q.get('ads') || '',
  };
}

class Server {
  /**
   * @param {import('./pipeline').Pipeline} pipeline shared pipeline instance;
   *        the server can trigger background runs through it (POST /api/lookup).
   */
  constructor(pipeline) {
    this.pipeline = pipeline;
  }

  listen(port, host) {
    this.server = http.createServer((req, res) => {
      try {
        this._route(req, res);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e && e.message) });
      }
    });
    return new Promise((resolve) => {
      this.server.listen(port, host, () => resolve(this.server));
    });
  }

  close() {
    return new Promise((resolve) => this.server && this.server.close(resolve));
  }

  _route(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    const isGet = req.method === 'GET' || req.method === 'HEAD';

    if (!isGet && !(req.method === 'POST' && p === '/api/lookup')) {
      return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    }

    // API
    if (p === '/api/health') return sendJson(res, 200, { ok: true });
    if (p === '/api/stats') return this._stats(res);
    if (p === '/api/pipeline') return sendJson(res, 200, this.pipeline.status());
    if (p === '/api/categories') return sendJson(res, 200, { categories: this.pipeline.db.categories() });
    if (p === '/api/runs') return sendJson(res, 200, { runs: this.pipeline.db.listRuns(50) });
    if (p === '/api/lookup' && req.method === 'POST') return this._lookup(req, res);
    if (p === '/api/export') return this._export(u, res);
    if (p.startsWith('/api/apps/')) {
      const appId = decodeURIComponent(p.slice('/api/apps/'.length));
      return this._detail(appId, res);
    }
    if (p === '/api/apps') return this._list(u.searchParams, res);

    // static: UI
    if (p === '/' || p === '/index.html') return this._static(res, path.join(PUBLIC_DIR, 'index.html'));
    if (p.startsWith('/assets/')) {
      const file = path.basename(p);
      return this._static(res, path.join(this.pipeline.store.dir, file));
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  }

  _static(res, file) {
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('Not found');
      }
      res.writeHead(200, {
        'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(res.req && res.req.method === 'HEAD' ? undefined : buf);
    });
  }

  _stats(res) {
    const counts = this.pipeline.db.countByStatus();
    sendJson(res, 200, {
      ok: true,
      apps_total: counts.total,
      status_counts: { ok: counts.ok, error: counts.error, not_found: counts.not_found, blocked: counts.blocked },
      assets_bytes: this.pipeline.db.assetsBytes(),
      db_bytes: this.pipeline.db.dbSizeBytes(),
      last_run: this.pipeline.db.lastRun(),
    });
  }

  _list(q, res) {
    const result = this.pipeline.db.pageApps(argsFromQuery(q));
    sendJson(res, 200, result);
  }

  _detail(appId, res) {
    const d = this.pipeline.detail(appId);
    if (!d) return sendJson(res, 404, { ok: false, error: 'app not in cache' });
    sendJson(res, 200, d);
  }

  _export(u, res) {
    const q = u.searchParams;
    const format = q.get('format') === 'json' ? 'json' : 'csv';
    const rows = this.pipeline.db.exportApps(argsFromQuery(q));
    const date = new Date().toISOString().slice(0, 10);
    if (format === 'json') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="psbulk-export-${date}.json"`,
      });
      return res.end(JSON.stringify(rows, null, 1));
    }
    const lines = [CSV_COLUMNS.join(',')];
    for (const r of rows) lines.push(CSV_COLUMNS.map((c) => csvEscape(r[c])).join(','));
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="psbulk-export-${date}.csv"`,
    });
    res.end('\uFEFF' + lines.join('\r\n'));
  }

  async _lookup(req, res) {
    let body;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw new Error('request too large');
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: `bad request: ${e.message}` });
    }
    if (!body || (typeof body.ids !== 'string' && !Array.isArray(body.ids)) || !String(body.ids || '').trim()) {
      return sendJson(res, 400, { ok: false, error: 'field "ids" is required (string or array)' });
    }
    const level = body.level && LEVELS[body.level] ? body.level : this.pipeline.flags.level;
    if (this.pipeline.isRunning()) {
      return sendJson(res, 409, { ok: false, error: 'pipeline already running', pipeline: this.pipeline.status() });
    }

    // serialize: one pipeline run at a time per process
    this.pipeline.flags.level = level;
    const plan = this.pipeline.plan(body.ids);
    const queuedNew = plan.buckets.new.length + plan.buckets.refetch.length + plan.buckets.upgrade.length;
    const cached = plan.buckets.cached.length + plan.buckets.skipped_failed.length;

    this.pipeline.run({ ids: body.ids, source: 'ui' })
      .catch((e) => console.error('[psbulk] background run failed:', e.message));

    sendJson(res, 202, {
      ok: true,
      level,
      queued_new: queuedNew,
      cached,
      invalid: plan.invalid.map((i) => i.raw),
    });
  }
}

module.exports = { Server, argsFromQuery };
