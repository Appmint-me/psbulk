#!/usr/bin/env node
'use strict';

/**
 * psbulk — cache-aware bulk Google Play metadata lookup + local API + web UI.
 *
 *   node app.js                 interactive run against ids.txt, then hint to serve
 *   node app.js --serve         serve the UI + API only
 *   node app.js --dry-run       show the plan (what's new vs cached) without fetching
 *
 * The tool creates ids.txt on first run and only fetches ids NOT already in
 * the cache (unless refreshing). Every dependency is auto-installed on first
 * use. See README.md for the full flag list.
 */

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const readline = require('readline/promises');

const { ensureDeps } = require('./lib/bootstrap');
const { Pipeline, ROOT } = require('./lib/pipeline');
const { Server } = require('./lib/server');
const { LEVELS } = require('./lib/scraper');

const SAMPLE_IDS = `# psbulk input file — one Play Store app id per line.
# Lines starting with # are ignored. Full Play Store URLs are also accepted.
# Re-runs automatically skip ids that are already in the cache.

com.spotify.music
com.whatsapp
com.instagram.android
`;

const VERSION = require('./package.json').version;

function parseCliArgs(argv) {
  const { values, tokens } = parseArgs({
    argv,
    options: {
      'ids': { type: 'string', short: 'i' },
      'level': { type: 'string', short: 'l' },
      'serve': { type: 'boolean' },
      'port': { type: 'string', short: 'p' },
      'host': { type: 'string' },
      'dry-run': { type: 'boolean' },
      'force': { type: 'boolean' },
      'retry-failed': { type: 'boolean' },
      'refresh-older-than': { type: 'string' },
      'reviews': { type: 'string' },
      'no-assets': { type: 'boolean' },
      'max-screens': { type: 'string' },
      'concurrency': { type: 'string', short: 'c' },
      'limit': { type: 'string' },
      'country': { type: 'string' },
      'lang': { type: 'string' },
      'data-dir': { type: 'string' },
      'yes': { type: 'boolean' },
      'help': { type: 'boolean', short: 'h' },
      'version': { type: 'boolean', short: 'v' },
    },
    allowPositionalItems: true,
  });
  return values;
}

function printHelp() {
  console.log(`psbulk v${VERSION} — bulk Play Store metadata lookup

USAGE
  node app.js [flags]        run the pipeline for ids.txt (interactive)
  node app.js --serve        start the web UI + API only
  node app.js --dry-run      plan only: show new vs cached ids, fetch nothing

INPUT
  -i, --ids <file>           ids file (default: ./ids.txt, created if missing)

FETCH LEVEL (asked interactively if not given)
  -l, --level <level>        basic | standard | full
                               basic    1 request/app: core metadata
                               standard + reviews, icon, screenshots   (default)
                               full     + developer catalog

CACHE
  --force                      refetch everything (ignore cache)
  --refresh-older-than <days>  refetch cached apps older than N days
  --retry-failed               refetch ids known as not_found/blocked/error
  --limit <n>                  process only the first n pending ids

FETCH TUNING
  -c, --concurrency <n>        parallel workers (default 4, max 16)
  --reviews <n>                reviews per app for standard+ (default 10, 0 = skip)
  --max-screens <n>            screenshots downloaded per app (default 4)
  --no-assets                  don't download images (URLs are still cached)
  --country <cc>               Play country (default us)
  --lang <locale>              Play language (default en)

SERVER
  --serve                      start server (combined with ids run? use two terminals)
  -p, --port <n>               port (default 3269)
  --host <addr>                bind address (default 127.0.0.1)

OTHER
  --data-dir <dir>             data directory (default ./data)
  -y, --yes                    non-interactive: use defaults, no prompts
  -h, --help                   this help
  -v, --version                print version`);
}

function humanCount(n) {
  if (n == null) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function humanBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function banner() {
  console.log(`
  ██████╗ ███████╗██████╗ ██╗    ██╗   ██╗██████╗
  ██╔═██╗██╔════╝██╔══██╗██║    ██║   ██║██╔══██╗  bulk Play Store lookup v${VERSION}
  ██████╔╝█████╗  ██████╔╝██║    ██║   ██║██████╔╝  cache-aware • server • web UI
  ██╔══██╗██╔══╝  ██╔══██╗██║    ██║   ██║██╔═══╝
  ██████╔╝███████╗██║  ██║███████╗╚██████╔╝██║      data/ = local cache (sqlite + images)
`);
}

async function promptLevel(rl, flags) {
  console.log('\nHow much metadata should be fetched per app?');
  console.log('  1) basic    — 1 request/app: name, installs, rating, category, version…');
  console.log('  2) standard — + reviews, icon, screenshots  (recommended)');
  console.log('  3) full     — + developer catalog (other apps by the same dev)');
  const ans = (await rl.question('\nLevel [2/standard]: ')).trim().toLowerCase();
  switch (ans) {
    case '1': case 'basic': return 'basic';
    case '2': case '': case 'standard': case 's': return 'standard';
    case '3': case 'full': case 'f': return 'full';
    default:
      console.log('  (unrecognized input — using standard)');
      return 'standard';
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let a;
  try {
    a = parseCliArgs(argv);
  } catch (e) {
    console.error(`[psbulk] ${e.message}\nUse --help for usage.`);
    process.exit(2);
  }
  if (a.help) return printHelp();
  if (a.version) return console.log(`psbulk v${VERSION}`);

  if (!ensureDeps()) process.exit(1);

  const intOpt = (v, dflt) => (v == null || !Number.isFinite(parseInt(v, 10)) ? dflt : parseInt(v, 10));
  const flags = {
    level: a.level && LEVELS[a.level] ? a.level : null, // resolved below
    reviews: intOpt(a.reviews, 10),
    assets: !a['no-assets'],
    maxScreens: intOpt(a['max-screens'], 4),
    concurrency: intOpt(a.concurrency, 4),
    force: !!a.force,
    retryFailed: !!a['retry-failed'],
    refreshOlderThanDays: parseInt(a['refresh-older-than'] || '0', 10) || 0,
    limit: intOpt(a.limit, 0),
    country: a.country || 'us',
    lang: a.lang || 'en',
    dataDir: a['data-dir'] ? path.resolve(a['data-dir']) : path.join(ROOT, 'data'),
  };

  // ---- serve mode --------------------------------------------------------
  if (a.serve) {
    flags.level = flags.level || 'standard';
    const pipeline = new Pipeline(flags);
    const port = intOpt(a.port, 3269);
    const host = a.host || '127.0.0.1';
    const server = new Server(pipeline);
    await server.listen(port, host);
    banner();
    console.log(`  Serving  →  http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(`  Cache    →  ${flags.dataDir}  (${pipeline.db.countByStatus().total} apps)\n`);
    console.log('  Press Ctrl+C to stop.');
    process.on('SIGINT', async () => {
      console.log('\n[psbulk] shutting down…');
      await server.close();
      process.exit(0);
    });
    return; // http keeps the process alive
  }

  // ---- pipeline mode (CLI) ----------------------------------------------
  banner();

  const idsFile = a.ids ? path.resolve(a.ids) : path.join(ROOT, 'ids.txt');
  if (!fs.existsSync(idsFile)) {
    fs.writeFileSync(idsFile, SAMPLE_IDS);
    console.log(`[psbulk] created a starter ${path.basename(idsFile)} at ${idsFile}`);
    console.log('[psbulk] put your Play Store app ids in it (one per line) and run me again.');
    return;
  }
  const idsContent = fs.readFileSync(idsFile, 'utf8');
  if (!idsContent.trim()) {
    console.log(`[psbulk] ${idsFile} is empty — add some app ids (one per line) first.`);
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!flags.level) {
      if (a.yes) flags.level = 'standard';
      else flags.level = await promptLevel(rl, flags);
    }

    const probe = new Pipeline(flags);
    const plan = probe.plan(idsContent);

    console.log(`\nInput:      ${plan.ids.length} unique valid id(s) from ${path.relative(process.cwd(), idsFile)}`);
    if (plan.invalid.length) {
      console.log(`Invalid:    ${plan.invalid.length} line(s) ignored, e.g. "…${plan.invalid[0].reason}"`);
    }
    const b = plan.buckets;
    console.log(`Plan:       ${b.new.length} new · ${b.upgrade.length} upgrade(s) · ${b.refetch.length} refetch · ${b.cached.length} cached · ${b.skipped_failed.length} known-failed`);
    const todo = b.new.length + b.upgrade.length + b.refetch.length;
    if (!todo) {
      console.log('\nNothing new to fetch — every id is already cached.');
      console.log('Tips: use --force to refetch, --retry-failed to retry broken ids, or add ids to ids.txt.');
      console.log('Browse your cache:  node app.js --serve');
      return;
    }
    if (FlagsIsDry(a)) return console.log('[psbulk] dry run — nothing fetched.');

    if (!a.yes) {
      const go = (await rl.question(`\nFetch ${todo} app(s) at level "${flags.level}"? [Y/n] `)).trim().toLowerCase();
      if (go && go !== 'y' && go !== 'yes') return console.log('Aborted.');
    }

    // progress rendering: single status line, failures printed in full
    let lastLine = '';
    const log = (ev) => {
      if (ev.type === 'item') {
        if (ev.outcome === 'failed') {
          process.stdout.write('\n  ✗ ' + ev.appId + ' — ' + (ev.message || 'failed') + '\n');
        } else {
          const status = `  [${ev.processed}/${ev.total}] ok=${pipeline.active ? pipeline.active.ok : '?'} fail=${pipeline.active ? pipeline.active.failed : '?'}  ${ev.appId}`;
          lastLine = status;
          process.stdout.write('\r\x1b[2K' + status);
        }
      } else if (ev.type === 'warn' || ev.type === 'asset-error') {
        process.stdout.write('\n  ! ' + ev.message + '\n');
      }
    };

    const pipeline = new Pipeline(flags);
    const summary = await pipeline.run({ ids: idsContent, source: 'ids.txt', log });
    process.stdout.write('\r\x1b[2K' + lastLine + '\n');

    console.log(`\nDone in ${(summary.duration_ms / 1000).toFixed(1)}s — run #${summary.run_id}`);
    console.log(`  +${summary.added} fetched · ${summary.upgraded} upgraded · ${summary.cached} cached · ${summary.failed} failed` +
      (summary.invalid ? ` · ${summary.invalid} invalid` : '') +
      (summary.limited ? ` · ${summary.limited} left for next run (--limit)` : ''));
    if (summary.failed) console.log('  (failed ids are remembered — rerun with --retry-failed, or wait if rate-limited)');
    console.log('\nBrowse it:   node app.js --serve   →  http://localhost:3269');
  } catch (e) {
    console.error(`\n[psbulk] run failed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
}

function FlagsIsDry(a) {
  return !!a['dry-run'];
}

main().catch((e) => {
  console.error('[psbulk] fatal:', e && (e.stack || e.message));
  process.exit(1);
});
