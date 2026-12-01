'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Db, isoNow } = require('../lib/db');
const { Server } = require('../lib/server');

function tmpDataDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `psbulk-${name}-`));
  return dir;
}

function fakeApp(n, over = {}) {
  return {
    app_id: `com.example.app${n}`,
    status: 'ok',
    error: null,
    level: 'standard',
    first_seen_at: isoNow(),
    last_fetched_at: isoNow(),
    title: `App ${n}`,
    summary: `Summary ${n}`,
    description: `Long description ${n}`,
    developer: `Dev ${n % 2}`,
    developer_id: `dev${n % 2}`,
    category: n % 2 ? 'Games' : 'Music',
    installs_raw: `${n},000+`,
    installs_floor: n * 1000,
    installs_max: (n + 1) * 1000,
    rating: 4 + (n % 10) / 10,
    score_text: '4.4',
    ratings_count: n * 137,
    reviews_count: n * 11,
    histogram: JSON.stringify({ 1: n, 2: n, 3: n, 4: n, 5: n }),
    version: '1.0.1',
    size: null,
    android_version_text: '8.0',
    content_rating: 'Everyone',
    content_rating_desc: null,
    free: n % 3 === 0 ? 0 : 1,
    price: n % 3 === 0 ? 2.99 : 0,
    price_text: n % 3 === 0 ? '$2.99' : 'Free',
    iap_range: null,
    ads: n % 2 ? 1 : 0,
    released: 'Jan 1, 2020',
    updated_at: isoNow(),
    icon_url: `https://example.com/icon${n}`,
    header_image_url: null,
    url: `https://play.google.com/store/apps/details?id=com.example.app${n}`,
    screenshots_count: 2,
    reviews_stored: 1,
    dev_apps: null,
    dev_apps_error: null,
    data: JSON.stringify({ appId: `com.example.app${n}`, screenshots: [] }),
  };
}

test('db: schema init is idempotent and driver works', () => {
  const dir = tmpDataDir('schema');
  const db = new Db(path.join(dir, 'cache.db'));
  db.close();
  const db2 = new Db(path.join(dir, 'cache.db')); // reopen = schema re-runs fine
  db2.close();
});

test('db: upsert + get roundtrip, boolean coercion, pagination & sorts', () => {
  const dir = tmpDataDir('crud');
  const db = new Db(path.join(dir, 'cache.db'));
  for (let i = 1; i <= 8; i++) db.upsertApp(fakeApp(i));

  const got = db.getApp('com.example.app1');
  assert.strictEqual(got.title, 'App 1');
  assert.strictEqual(got.free, true); // app1: free=1
  assert.strictEqual(got.ads, true);
  const app3 = db.getApp('com.example.app3');
  assert.strictEqual(app3.free, false); // 3 % 3 === 0 -> paid
  assert.ok(got.data && got.data.appId === 'com.example.app1');

  const page = db.pageApps({ sort: 'installs_floor', dir: 'desc', page: 1, per_page: 3 });
  assert.strictEqual(page.total, 8);
  assert.strictEqual(page.pages, 3);
  assert.strictEqual(page.rows[0].downloads_floor, 8000); // contract alias for installs_floor
  assert.strictEqual(typeof page.rows[0].contains_ads, 'boolean');
  assert.strictEqual(typeof page.rows[0].offer_iap, 'boolean');
  assert.strictEqual(typeof page.rows[0].free, 'boolean');
  assert.strictEqual(page.rows.length, 3);

  const filtered = db.pageApps({ query: 'app', sort: 'rating', dir: 'asc', page: 1, per_page: 50, status: 'ok' });
  assert.strictEqual(filtered.total, 8);

  const byDev = db.pageApps({ query: 'Dev 1', page: 1, per_page: 50 });
  assert.strictEqual(byDev.total, 4);

  const freeOnly = db.pageApps({ price: 'free', page: 1, per_page: 50 });
  assert.ok(freeOnly.total < 8 && freeOnly.total >= 1);

  const minDl = db.pageApps({ min_downloads: 5000, page: 1, per_page: 50 });
  assert.strictEqual(minDl.total, 4);
  db.close();
});

test('db: failed status rows persist (not_found marker blocks refetch)', () => {
  const dir = tmpDataDir('fails');
  const db = new Db(path.join(dir, 'cache.db'));
  db.upsertApp({ app_id: 'com.gone.app', status: 'not_found', error: 'app(…): App not found (404)',
    level: 'basic', first_seen_at: isoNow(), last_fetched_at: isoNow() });
  const row = db.getApp('com.gone.app');
  assert.strictEqual(row.status, 'not_found');
  const counts = db.countByStatus();
  assert.strictEqual(counts.not_found, 1);
  db.close();
});

test('db: reviews replace is idempotent and assets upsert updates local_path', () => {
  const dir = tmpDataDir('reviews');
  const db = new Db(path.join(dir, 'cache.db'));
  db.upsertApp(fakeApp(1));
  const reviews = [{ review_id: 'r1', author: 'A', score: 5, date: isoNow(), thumbs_up: 1, title: 'T', text: 'x', reply_date: null, reply_text: null }];
  db.replaceReviews('com.example.app1', reviews);
  db.upsertAssets('com.example.app1', [{ kind: 'icon', url: 'https://e/i', local_path: null, bytes: null }]);
  db.upsertAssets('com.example.app1', [{ kind: 'icon', url: 'https://e/i', local_path: '/assets/abc.jpg', bytes: 123 }]);
  db.replaceReviews('com.example.app1', reviews); // idempotent re-run
  assert.strictEqual(db.getReviews('com.example.app1').length, 1);
  const assets = db.getAssets('com.example.app1');
  assert.strictEqual(assets.length, 1);
  assert.strictEqual(assets[0].local_path, '/assets/abc.jpg');
  assert.strictEqual(db.assetsBytes(), 123);
  // icon_path resolution in list rows (served to the UI)
  const pageRow = db.pageApps({ page: 1, per_page: 10, sort: 'app_id', dir: 'asc' }).rows
    .find((r) => r.app_id === 'com.example.app1');
  assert.strictEqual(pageRow.icon_path, '/assets/abc.jpg');
  db.close();
});

test('db: runs bookkeeping', () => {
  const dir = tmpDataDir('runs');
  const db = new Db(path.join(dir, 'cache.db'));
  const runId = db.startRun({ started_at: isoNow(), source: 'test', level: 'basic', country: 'us', lang: 'en', total: 3 });
  db.finishRun(runId, { added: 2, upgraded: 0, cached: 1, failed: 0, invalid: 0 });
  const last = db.lastRun();
  assert.strictEqual(last.run_id, runId);
  assert.strictEqual(last.added, 2);
  assert.ok(last.finished_at);
  assert.strictEqual(db.listRuns(5).length, 1);
  db.close();
});

test('server: stats, list, detail, export, pipeline idle', async () => {
  const dir = tmpDataDir('server');
  const { Pipeline } = require('../lib/pipeline');
  const pipeline = new Pipeline({ dataDir: dir, reviews: 0, assets: false });
  for (let i = 1; i <= 3; i++) pipeline.db.upsertApp(fakeApp(i));
  pipeline.db.upsertApp(fakeApp(1)); // ensure stable

  const server = new Server(pipeline);
  const srv = await server.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${srv.address().port}`;

  const stats = await (await fetch(`${base}/api/stats`)).json();
  assert.strictEqual(stats.ok, true);
  assert.strictEqual(stats.apps_total, 3);

  const listed = await (await fetch(`${base}/api/apps?sort=rating&dir=desc&per_page=2`)).json();
  assert.strictEqual(listed.total, 3);
  assert.strictEqual(listed.rows.length, 2);
  assert.ok(listed.rows[0].rating >= listed.rows[1].rating);

  const filters = await (await fetch(`${base}/api/apps?query=Dev 0&status=ok`)).json();
  assert.ok(filters.total >= 1);

  // contract aliases: UI sends sort=downloads_floor (must be translated), reads downloads_* fields
  const byInstalls = await (await fetch(`${base}/api/apps?sort=downloads_floor&dir=asc&per_page=3`)).json();
  assert.ok(byInstalls.rows[0].downloads_floor <= byInstalls.rows[byInstalls.rows.length - 1].downloads_floor);
  assert.ok('downloads_raw' in byInstalls.rows[0]);
  assert.ok('contains_ads' in byInstalls.rows[0]);
  assert.ok('offer_iap' in byInstalls.rows[0]);

  const detail404 = await fetch(`${base}/api/apps/com.nope.nope`);
  assert.strictEqual(detail404.status, 404);
  const detail = await (await fetch(`${base}/api/apps/com.example.app1`)).json();
  assert.strictEqual(detail.title, 'App 1');
  assert.ok(Array.isArray(detail.reviews));
  assert.ok(detail.raw && detail.raw.appId === 'com.example.app1');

  const pipelineStatus = await (await fetch(`${base}/api/pipeline`)).json();
  assert.strictEqual(pipelineStatus.running, false);

  const cats = await (await fetch(`${base}/api/categories`)).json();
  assert.strictEqual(cats.categories.length, 2);

  const csvRes = await fetch(`${base}/api/export?format=csv`);
  const csv = await csvRes.text();
  assert.ok(csv.startsWith('app_id,title'));
  assert.ok(csv.includes('com.example.app1'));
  assert.ok(/attachment; filename="psbulk-export-/.test(csvRes.headers.get('content-disposition')));

  const health = await (await fetch(`${base}/api/health`)).json();
  assert.strictEqual(health.ok, true);

  await server.close();
  pipeline.db.close();
});
