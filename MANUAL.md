# psbulk — Complete Manual

> Bulk Play Store metadata harvester: cache-aware lookup of thousands of app ids,
> stored locally in SQLite + on-disk images, served through an HTTP API and a web UI.
> This single document explains everything — usage, internals, troubleshooting and
> how to extend the tool. Written so a junior developer can run and work on it
> without any other context.

**Location of everything:** the tool lives in `psbulk/`. Run every command in this
document from inside that folder unless stated otherwise.

```bash
cd psbulk
```

---

## 1 · What is this tool?

You give it a list of Google Play app ids (package names like `com.spotify.music`).
It fetches each app's metadata (title, installs, rating, reviews, screenshots,
developer catalog…), stores it **once** in a local cache, and serves a searchable
web UI over it. On every later run it **only fetches ids it has never seen** — that
is the whole point: bulk app recon without hammering Google or re-doing work.

```
ids.txt ──▶ normalize & dedupe ──▶ diff vs cache ──▶ fetch only NEW ids
                (lib/normalize)      (lib/pipeline)        │
                                                            ▼
                     web UI ◀── HTTP API ◀── SQLite + images on disk
                    (public/)    (lib/server)     (data/)
```

Feature summary:

| Feature | Where |
|---|---|
| Ids input file with comments/URLs/dupes tolerated | `ids.txt`, or `--ids <file>` |
| Cache diff: only new ids hit the network | `lib/pipeline.js` planner |
| Three fetch levels chosen in the terminal | `basic` / `standard` / `full` |
| Install counts as raw + numeric floor + Play's max estimate | `lib/pipeline.js` mapper |
| Exact rating score, rating counts, per-star histogram | stored per app |
| 10 newest reviews per app (configurable) | `--reviews <n>` |
| Icon, header image, screenshots downloaded to disk | `lib/assets.js` |
| Developer catalog ("other apps by this dev") | `--level full` |
| Local HTTP API + database browser UI (table/grid views) | `lib/server.js`, `public/index.html` |
| Sort / search / filter / paginate / export CSV+JSON | UI toolbar |
| Bulk lookup straight from the browser | UI "Bulk lookup" modal |
| Missing dependencies auto-install on first run | `lib/bootstrap.js` |
| 13 offline unit tests | `npm test` |

**What it deliberately is NOT:** it does not spy on users, needs no Google account,
no API keys, no build step, no database server. It is a polite, cache-first scraper
with a UI on top. Scraping Play is against Google's ToS — this is a research tool;
keep request volumes sane (§10).

---

## 2 · Requirements & installation

| Requirement | Detail |
|---|---|
| Node.js | **>= 22.5** (uses built-in `node:sqlite`). 24.x recommended. Check with `node --version`. |
| npm | Ships with Node. |
| Network | Only for fetching Play data + one-time dependency install. |
| Disk | Small: ~1MB per 10 apps with default image settings. |

**Installation = nothing**: there is no separate install step. On first run the tool
checks for its one required dependency and installs it automatically:

```
[psbulk] first run: installing missing dependencies (google-play-scraper)…
[psbulk] dependencies ready.
```

If that automatic step fails (offline / corporate proxy), do it manually — same thing:

```bash
npm install
```

`better-sqlite3` is declared as an *optional* dependency: it is only used as a
fallback SQLite driver on Node versions older than 22.5. If its native build fails
on your machine it does **not** matter on modern Node.

---

## 3 · Quickstart (the 3 commands)

```bash
# 1. fetch everything new from ids.txt (asks you questions, shows progress)
node app.js

# 2. (optional) preview what *would* be fetched — zero network requests
node app.js --dry-run

# 3. browse the results in your browser
node app.js --serve
# open http://localhost:3269
```

If `ids.txt` doesn't exist, the first command creates a starter file for you, tells
you to fill it in, and exits — run it again afterwards.

`ids.txt` accepts one id per line, plus anything reasonable you throw at it:

```
# comments and blank lines are ignored
com.spotifm.music.example.typo        ← reported as invalid, skipped
"https://play.google.com/store/apps/details?id=com.whatsapp&hl=en"   ← URLs work
"com.quoted.from.csv"                 ← CSV-style quotes stripped
com.spotify.music
com.spotify.music                     ← duplicates collapse automatically
```

---

## 4 · Every command-line flag (reference)

```text
USAGE
  node app.js [flags]        run the pipeline for ids.txt (interactive)
  node app.js --serve        start the web UI + API only
  node app.js --dry-run      plan only: show new vs cached ids, fetch nothing
```

| Flag | Default | Meaning |
|---|---|---|
| `-i, --ids <file>` | `./ids.txt` | Input file. Created with sample content if missing. |
| `-l, --level x` | asked in terminal | `basic` \| `standard` \| `full` (see §5). |
| `--serve` | off | Start the HTTP server instead of running the pipeline. Never auto-runs ids.txt. |
| `-p, --port <n>` | `3269` | Server port. |
| `--host <addr>` | `127.0.0.1` | Bind address. `0.0.0.0` = expose to your network (your call). |
| `--dry-run` | off | Print the plan (new / upgrade / cached / invalid), fetch nothing. |
| `--force` | off | Refetch **all ok apps** at the requested level, cache ignored. |
| `--refresh-older-than <days>` | off | Refetch ok apps whose data is older than N days. |
| `--retry-failed` | off | Retry ids recorded as `not_found`/`blocked`/`error`. Failed ids are never retried otherwise. |
| `--limit <n>` | no limit | Process only the first *n* pending ids this run; the rest stay for next time (checkpoint pattern). |
| `-c, --concurrency <n>` | `4` | Parallel fetch workers (hard-capped at 16; keep ≤8 — Play rate-limits). |
| `--reviews <n>` | `10` | Reviews stored per app (standard+ levels). `0` = skip reviews. |
| `--max-screens <n>` | `4` | Screenshots *downloaded* per app. `0` = none (URLs still cached). |
| `--no-assets` | off | Don't download any images. The UI then loads original Play CDN URLs. |
| `--country <cc>` | `us` | Play storefront country. Some apps exist only in certain countries. |
| `--lang <locale>` | `en` | Play language. |
| `--data-dir <dir>` | `./data` | Where the SQLite file + images live. |
| `-y, --yes` | off | Non-interactive: use defaults, never prompt. For scripts/cron. |
| `-h, --help` / `-v, --version` | | Help / version. |

Exit codes: `0` success, `1` run failed, `2` bad arguments.

### Recipes (copy-paste)

```bash
# first contact: see what would happen, fetch nothing
node app.js --dry-run

# normal evening run of a big file, checkpointed 500 at a time, no questions asked
node app.js --ids ../appid.txt --limit 500 --level full -y

# tomorrow: same command — cached apps are skipped, the NEXT 500 get fetched
node app.js --ids ../appid.txt --limit 500 --level full -y

# top up apps fetched long ago (e.g. older than 30 days)
node app.js --ids ../appid.txt --refresh-older-than 30 --level standard -y

# huge list, only metadata, images at original URLs later (saves disk/bandwidth)
node app.js --ids big.txt --level basic --no-assets -c 6 -y

# an app looks geo-restricted or wrong-region? try another storefront
node app.js --ids ../appid.txt --country de --retry-failed -y

# serve the UI on another port / for your LAN
node app.js --serve -p 8080 --host 0.0.0.0
```

### What you'll see in the terminal (interactive run)

```text
  ██████╗ ...   bulk Play Store lookup v1.0.0

How much metadata should be fetched per app?
  1) basic    — 1 request/app: name, installs, rating, category, version…
  2) standard — + reviews, icon, screenshots  (recommended)
  3) full     — + developer catalog (other apps by the same developer)

Level [2/standard]:

Input:      195 unique valid id(s) from ids.txt
Invalid:    1 line(s) ignored, e.g. "…not a valid app id"
Plan:       24 new · 2 upgrade(s) · 0 refetch · 170 cached · 0 known-failed

Fetch 26 app(s) at level "standard"? [Y/n] y
  [12/26] ok=12 fail=0  com.example.app
  ✗ com.example.deadapp — app(com.example.deadapp): App not found (404)

Done in 18.4s — run #7
  +25 fetched · 1 upgraded · 170 cached · 1 failed
```

Counters explained (they add up to the total unique valid ids):

- **fetched/added** — new ids processed *plus* `--force` refetches
- **upgraded** — cached ids raised to a higher level (only missing parts fetched, §6)
- **cached** — skipped because already up to date **+** known-failed ids you didn't
  ask to retry **+** ids left unprocessed because of `--limit`
- **failed** — attempted this run but Google had nothing (page 404) or pushed back

---

## 5 · Fetch levels — what each stores

Apps store a `level` marker: `basic` → `standard` → `full`. A run never *downgrades*
an app's stored knowledge (a `--force --level basic` refresh of a `full` app keeps
full data and only re-reads the detail page).

| level | requests/app | fields stored |
|---|---|---|
| `basic` | 1 | title, summary, description, developer + ids, category, installs range, rating + counts, histogram, version, content rating, price/IAP/ads, released/updated, icon URL, Play URL, raw doc |
| `standard` *(default)* | 2 + images | basic **+** 10 newest reviews, icon/header/first N screenshots downloaded to `data/assets/` (URL rows always recorded, so the UI can fall back to originals) |
| `full` | 3 + images | standard **+** developer catalog: up to 30 sibling apps by the same developer |

**Install counts — the honest section.** Google never publishes exact install counts;
everything public is a bucketed range. psbulk stores three numbers per app:

- `installs_raw` — what the store shows: `"10,000,000+"`
- `installs_floor` — numeric lower bound (sortable): `10000000`
- `installs_max` — Play's own upper-bound estimate from the data-safety section,
  often surprisingly tight (e.g. `100,000+ … ≤ 338,811`)

What *is* exact: the average rating (5 decimal places, e.g. `4.611111`), the rating
count, and the 1★–5★ histogram. No tool can give exact installs — only the owner's
Play Console has them. Trust nothing that claims otherwise.

---

## 6 · How the cache logic works (why re-runs are cheap)

Every app row has: `status`, `level`, `first_seen_at`, `last_fetched_at`. When a run
plans its work, each id falls into exactly one bucket — decided in `pipeline._planAction`:

```text
id not in DB?                              → FETCH as new
status is not_found/blocked/error?
    --retry-failed?                        → FETCH again
    otherwise                               → skip (remembered failure — never re-hit)
status is ok:
    --force?                               → FETCH (full refetch, no downgrade)
    --refresh-older-than and data is stale?→ FETCH
    stored level >= requested level?       → skip (cached, up to date)
    stored level lower                     → UPGRADE (fetch only missing pieces)
```

Upgrade semantics (no wasted requests):

- `basic → standard`: fetch reviews + download images. The detail page is **not**
  re-scraped; the already-stored raw document provides image URLs.
- `→ full`: fetch the developer catalog (plus reviews/images refresh at the
  requested level).

Failure handling:

- App genuinely gone (`App not found (404)`) → row saved with `status=not_found`
  including the error message. It is counted, visible in the UI with a red chip,
  and never retried unless `--retry-failed`.
- Rate limiting / Google pushback → `status=blocked`, worker backs off (§8).
- A partial failure (e.g. reviews blocked but detail fine) stores the app at the
  highest **fully achieved** level — the next standard run auto-completes it
  (self-healing; see `_achievedLevel`).

**Checkpoint safety:** each app is committed in ONE SQLite transaction (app row +
reviews + assets together). Kill the process at item 47,000 → on restart the diff
skips the 46,999 finished apps and resumes at 47,000. `data/` can be deleted safely
at any time; everything regenerates.

---

## 7 · Running modes & process model

| Mode | Command | What runs |
|---|---|---|
| CLI pipeline | `node app.js` | synchronous run; interactive prompts unless `-y` |
| Server | `node app.js --serve` | HTTP API + UI only; does **not** run ids.txt |
| Server + UI-triggered runs | UI Bulk lookup | the **same process** runs the pipeline in the background; `POST /api/lookup` enqueues ids, `GET /api/pipeline` reports live progress, a second concurrent request gets HTTP 409 |

The server binds loopback (`127.0.0.1`) by default — only you can reach it.
Pass `--host 0.0.0.0` to share on your LAN (the data is then visible to your
network; there is no authentication).

`--serve` starts the server with the same pipeline instance, so lookups from the
browser and the terminal behave identically. One pipeline run at a time per
process, by design (SQLite stays consistent; the 409 keeps things honest across
both entry points).

---

## 8 · Architecture — every module and why it exists

```
psbulk/
├── app.js              CLI entry: arg parsing, prompts, progress rendering, mode switch
├── ids.txt             default input file
├── package.json        pins google-play-scraper; optional better-sqlite3
├── lib/
│   ├── bootstrap.js    first-run dependency check/auto-install
│   ├── normalize.js    id parsing/validation/count parsing (pure functions)
│   ├── db.js           SQLite schema + all queries (driver-agnostic)
│   ├── scraper.js      Play scraper wrapper: retries, pacing, error classification
│   ├── assets.js       image downloads, content-addressed storage
│   ├── pipeline.js     planner, worker pool, level logic, status registry
│   └── server.js       zero-dependency HTTP API + static file serving
├── public/
│   └── index.html      the whole web UI (single file, no framework, no CDN)
├── test/               13 offline unit tests (node --test)
└── data/               created at runtime:
    ├── cache.db        SQLite (WAL mode)
    └── assets/         <sha1-of-url>.<jpg|png|webp> image files
```

### app.js (entry)
Parses flags with Node's built-in `util.parseArgs` (unknown flags exit with a help
hint). Order: `--help/--version` → **bootstrap.ensureDeps()** → resolve flags →
`--serve` branch or the CLI pipeline branch (level prompt, plan print, `--dry-run`
short-circuit, `Y/n` confirm, run, summary). Progress is a single self-updating
`\r` status line; full detail line printed once per failure so terminals stay calm
at 100k ids. Interactive input uses `readline/promises`.

### lib/bootstrap.js
`require.resolve()` every dependency in `package.json`; if any is missing, runs
`npm install --omit=dev` with inherited stdio exactly once, re-checks, and on
failure prints the manual `npm install` instruction. No magic, no silent downloads —
it tells you what and why.

### lib/normalize.js (pure logic — 100% unit-tested)
- `normalizeIdToken(raw)` — trims; strips `# comments`; strips CSV-style wrapping
  quotes; extracts ids out of `play.google.com/...details?id=X` / `market://` URLs;
  validates against the Android package pattern (`[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+`,
  every segment starts with a letter).
- `parseIds(input)` — takes file text, a pasted blob, or an array. Line-wise with a
  fallback split on spaces/commas/semicolons; order-preserving dedupe; junk lines
  produce ONE invalid report (not one per word).
- `parseInstallFloor("10M+")` — numeric floor fallback used when the scraper
  doesn't provide `minInstalls`.

### lib/db.js
- **Driver adapter**: tries `node:sqlite` (`DatabaseSync`) first — zero native
  dependencies on Node ≥ 22.5 — falls back to `better-sqlite3`. Both are wrapped
  behind the 4 calls the app needs (`prepare/run/all/get`, `exec`, `tx`).
- **Schema v1** (`meta`, `apps`, `reviews`, `assets`, `runs`; see §11). Idempotent
  `CREATE TABLE IF NOT EXISTS` on every start; `meta.schema_version` is written so
  future migrations have a base.
- **Contract aliasing** — the database stores `installs_raw/floor/max` + `ads`, but
  the API is documented (and consumed by the UI) in Play-ish terms:
  `downloads_raw/floor/max` + `contains_ads`/`offer_iap`. `rowSelectList()` does
  that translation in one place so list/detail/export can never drift again.
- **Query builder** `pageApps(filters)` — whitelisted sorts, escaped args via SQL
  placeholders, `page/per_page` clamped (≤500), LIKE search over title/id/developer,
  and an icon-path subquery that resolves the locally stored icon for each row.
- `tx(fn)` wraps each app commit in `BEGIN IMMEDIATE … COMMIT` with rollback on
  error — the crash-resume guarantee.

### lib/scraper.js
The only place that talks to `google-play-scraper` (`10.1.4`). Adds the operational
layer a scraper needs and a page request doesn't provide:

- politeness delay between requests (randomized 250–550 ms per worker)
- exponential retries on transient errors (`1.5s · 3^n` + jitter)
- error **classification**: `App not found (404)` → terminal *not_found*;
  `under heavy load / 429 / captcha / network` → transient *blocked*;
  anything else → *error*. Only `not_found` fails fast without retries.
- a **global cooldown** when Google pushes back (up to ~45 s × attempt count)
- the verified fix for developer catalogs: Play dev ids arrive URL-encoded
  (`Spotify+AB`) but the developer page needs real spaces — `devId.replace(/\+/g,' ')`.

### lib/assets.js
Images are **content-addressed**: filename = `sha1(original URL)` + extension from
the actual `Content-Type` (max 5 MB, `.tmp` + rename for atomicity, 3 parallel
downloads). Consequences: identical images for identical URLs dedupe automatically,
no filename collisions at any scale, and rows that failed keep `local_path: NULL`
so the UI falls back to the original URL.

### lib/pipeline.js (the core loop)
- **Planner** — one batched SQL query for all ids (`getMetaRows`, chunked IN-lists)
  → bucket per id (§6). Note the rule: *never one query per id* — this is what keeps
  100k-id planning at milliseconds.
- **Worker pool** — `concurrency` async workers share a cursor over the pending
  queue. Per app: fetch detail → map to columns → fetch reviews/assets/dev per
  level → commit in one tx → update counters + the in-memory status registry the
  API exposes.
- **Level logic** — `_achievedLevel` keeps level honest on partial failure; upgrades
  only fetch missing pieces; a lower-level refresh never downgrades stored knowledge.
- **Status registry** — `pipeline.status()` is what `GET /api/pipeline` serves:
  `{running, processed/total, ok/failed/cached, current_app}` for the UI progress bar.

### lib/server.js
Plain `node:http`, no framework. Routes (see §12 for payloads), JSON helpers,
`HEAD` support, static file serving for the UI and `/assets/*`, CSV export with
proper quoting + BOM, `POST /api/lookup` that serializes runs (409 when busy) and
kicks the pipeline in the background. Everything binds to `--host` (default loopback).

### public/index.html
One dependency-free file (inline CSS/JS, system fonts, inline SVG icons) so the UI
works fully offline. Sections: state + URL sync (`?q=&sort=&view=grid&page=…` are
shareable), a localStorage page/detail cache (10-min TTL, LRU bounds, fingerprint =
apps_total + last run so finished runs automatically invalidate old pages), 15 s
stats polling, 1.5 s pipeline polling *only while a run is active*, table view +
**grid view** (cards with hover "View" pill), filters/search/sort both views,
pagination (25–500 per page), CSV/JSON export of the current filter, bulk-lookup
modal, run-history modal, empty/error states, toasts, theme toggle — and the
animated **detail popup** (springy scale+slide-in, blurred backdrop, tabs for
Overview / Reviews / Screenshots / Developer; respects `prefers-reduced-motion`).

---

## 9 · The web UI — every feature you can click

| Where | What it does |
|---|---|
| Header chips | apps cached · ok · errors · assets · DB size; green/red server dot (15 s health poll) |
| **Table view** | sortable columns (click header toggles asc/desc), status chips, click-to-copy app ids |
| **Grid view** (toggle in toolbar) | cards: icon, title, mono id (click = copy), developer, installs + rating + reviews/shots chips, status/level/category chips; hover = lift + "View" pill; contains its own Sort dropdown; keyboard: Tab to a card, Enter to open |
| Click any row/card | animated popup with the app's FULL data (see §12.2 for fields) |
| Popup tabs | Overview (description + all metadata + rating histogram bars) · Reviews (colored stars, dev replies, thumbs) · Screenshots (horizontal gallery, local file first) · Developer (catalog cards, cached badges) |
| Toolbar | search (350 ms debounce; `/` focuses, Enter forces), Status/Category/Min installs/Min rating/Price/Ads filters, per-page, view toggle, Export CSV/JSON |
| Bulk lookup modal | paste ids (any separators), pick level, Submit → live progress strip appears at top; invalid ids reported back |
| Runs modal | run history with durations and counters |
| "Clear cache" | wipes the browser-side localStorage cache only (never your data) |
| Footer | page navigation + `local cache` / `live` indicator |

---

## 10 · Scale, politeness, and time expectations

- Throughput at defaults (4 workers, pacing, retries): **roughly 5–10 apps/sec**.
  100k brand-new ids at `basic` ≈ 3–5 hours; `full` multiplies requests ×3 plus
  images. Plan overnight runs via the checkpoint pattern:
  `--limit 2000 -y` in a loop or cron — every run resumes where the last stopped.
- Google rate-limits aggressively. If many apps come back `blocked`: lower
  `-c/--concurrency` (≤4), don't run several CLI instances in parallel against
  the same ids, wait it out, later `--retry-failed` heals the backlog.
- Disk math: default settings ≈ icon+header+4 screenshots ≈ 0.5–1.5 MB per app.
  100k `full` apps can approach 50–100 GB of images — use `--no-assets` (URLs are
  still cached and the UI uses the originals) or `--max-screens 1` for big jobs.
- Apps are region-dependent: a `--country us` run marks a Germany-only app
  `not_found`. That is Play data behaving like Play data, not a tool bug.
- Region + dead-app statuses are *information*: filter the UI by
  `status=not_found` to see exactly what Play no longer serves.

---

## 11 · Data model (SQLite schema, exact)

`data/cache.db` — five tables, all keyed around `app_id`:

| Table | Purpose | Columns |
|---|---|---|
| `apps` | one row per id ever seen | `app_id` (PK), `status` (`ok|not_found|blocked|error`), `error`, `level`, `first_seen_at`, `last_fetched_at`, `title`, `summary`, `description`, `developer`, `developer_id`, `developer_internal_id`, `category`, `genre_id`, `installs_raw`, `installs_floor`, `installs_max`, `rating`, `score_text`, `ratings_count`, `reviews_count`, `histogram` (JSON), `version`, `size`, `android_version_text`, `content_rating`, `content_rating_desc`, `free`, `price`, `price_text`, `iap_range`, `ads`, `released`, `updated_at`, `icon_url`, `header_image_url`, `url`, `screenshots_count`, `reviews_stored`, `dev_apps` (JSON), `dev_apps_error`, `data` (the complete raw scraper document) |
| `reviews` | PK `(app_id, review_id)` | `author`, `score`, `date`, `thumbs_up`, `title`, `text`, `reply_date`, `reply_text` |
| `assets` | PK `(app_id, kind, url)` | `kind` (`icon|header|screenshot`), `local_path` (`/assets/…` or NULL), `bytes` |
| `runs` | audit of every run | `run_id`, `started_at`, `finished_at`, `source`, `level`, `country`, `lang`, `total`, `added`, `upgraded`, `cached`, `failed`, `invalid` |
| `meta` | schema housekeeping | `schema_version`, `driver` |

Handy for juniors — open the cache with the sqlite3 CLI if you have it:
`sqlite3 data/cache.db "SELECT app_id, installs_raw, rating FROM apps LIMIT 5"`
(read-only is safe even while the server runs thanks to WAL).

---

## 12 · HTTP API reference

Base URL: `http://localhost:3269`. All JSON. All endpoints accept `HEAD`.

### 12.1 Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | `{ok:true}` — liveness |
| `GET /api/stats` | cache totals, status counts, DB/asset sizes, last run summary |
| `GET /api/pipeline` | live run status (`running:false` + `last_run` when idle) |
| `GET /api/apps` | paginated list — params below |
| `GET /api/apps/:appId` | full record for one app (404 if not in cache) |
| `GET /api/categories` | distinct categories + counts |
| `GET /api/runs` | last 50 runs |
| `POST /api/lookup` | `{"ids": "text or array", "level": "standard"}` → `202` + plan counts; `409` if a run is active; `400` if `ids` missing |
| `GET /api/export?format=csv|json` | download the whole filtered set (CSV has Excel-friendly BOM) |
| `GET /assets/<file>` | image files from `data/assets/` |
| `GET /` | the web UI |

`GET /api/apps` query parameters:

| Param | Values |
|---|---|
| `query` | free text — matches title / app id / developer |
| `sort` | `app_id`, `title`, `developer`, `category`, `downloads_floor` (public alias for the DB's `installs_floor`), `rating`, `ratings_count`, `reviews_count`, `version`, `updated_at`, `released`, `first_seen_at`, `last_fetched_at` |
| `dir` | `asc` \| `desc` |
| `page` | ≥ 1 |
| `per_page` | ≤ 500 |
| `status` | `ok` \| `error` \| `not_found` \| `blocked` |
| `category` | exact string from `GET /api/categories` |
| `min_downloads` | number — matches `downloads_floor` |
| `min_rating` | number |
| `price` | `free` \| `paid` |
| `ads` | `yes` \| `no` |

Response: `{"total": 20, "page": 1, "per_page": 50, "pages": 1, "rows": [ … ]}`

### 12.2 Row + detail field reference

Every list row and detail contains (fields nullable — the UI handles nulls):

```
app_id, title, summary, developer, developer_id, developer_internal_id,
category, genre_id, version, size, android_version_text, content_rating,
content_rating_desc, free, price, price_text, iap_range, released, updated_at,
status, error, level, first_seen_at, last_fetched_at, icon_url, icon_path,
header_image_url, url, screenshots_count, reviews_stored, score_text,
rating, ratings_count, reviews_count
```

Plus the install-count triple and monetization flags — the fields you're most
likely to consume programmatically:

```
downloads_raw    "100,000+"    what Play displays
downloads_floor   100000        numeric lower bound (sortable)
downloads_max     338811        Play's own upper-bound estimate (nullable)
contains_ads      true|false
offer_iap         true|false
```

Detail (`GET /api/apps/:id`) additionally has:
`description`, `histogram` `{1..5}`, `developer_email`, `developer_website`,
`developer_address`, `video`, `video_image`, `icon_path`, `reviews` array
(`review_id, author, score, date, thumbs_up, title, text, reply_date, reply_text`),
`assets` array (`kind, url, local_path`), `dev_apps` array
(`app_id, title, developer, icon, score`), `dev_apps_error`, and `raw` — the
untouched original Play document for anything not promoted to a column.

---

## 13 · Troubleshooting (symptom → cause → fix)

| Symptom | Cause | Fix |
|---|---|---|
| `Cannot find module 'google-play-scraper'` | deps never installed (auto-install failed/ran offline) | `npm install`. Offline machines: copy a `node_modules/` folder from an online machine of the same OS/arch. |
| `Error: No SQLite driver available` | Node < 22.5 **and** better-sqlite3 failed to build | upgrade to Node ≥ 22.5 (recommended), or install build tools (`apt install build-essential python3` on Debian/Ubuntu) and re-run `npm install`. |
| `[psbulk] Unknown option '--xxx'` | typo in a flag | `node app.js --help` — the flag list in §4 matches exactly. |
| Many `✗ … App not found (404)` | dead ids **or wrong region** | dead apps are recorded honestly on purpose. If you *expect* them to exist, try `--country <cc>`. All other exception text is kept in the UI/status filter. |
| Many apps stuck `blocked`, "under heavy load" text | Google rate-limit — no scraper beats Play's floors | lower `-c` to 2, stop any parallel runs, wait 5–10 min, then `--retry-failed` to heal the backlog. For huge first passes consider `--level basic --no-assets`. |
| A full-level app has no Developer tab (empty catalog) in the popup | a small subset of developers has unscannable catalog pages (non-ASCII names, numeric dev ids, atypical layouts) | `dev_apps_error` keeps the reason in the record; the app simply remains at `standard` level and everything else is intact.
| `EADDRINUSE` on `--serve` | another process owns the port | `node app.js --serve -p <other-port>` |
| `SQLITE_BUSY: database is locked` (rare) | another writer is mid-transaction | WAL + a 5s busy timeout make this a stub; persistent sufferers should create a second data dir with `--data-dir` for the offending process. |
| Table shows `—` in the Installs column | only possible on data served by pre-fix versions — the DB always stored installs correctly; a serving-layer alias bug garbled the *output*. Fixed at the API layer, so cached data needed no refetch. | update the tool (`git pull` / replace the `lib/db.js` + `lib/server.js`), restart the server. Zero data migration. |
| Local load of the UI (localhost) but icons broken offline | assets were never downloaded (basic level or `--no-assets`) | it's by design — the UI then uses Play's CDN URLs. Full offline coverage: re-run with `--level standard`. |
| UI showing stale data after a run | the browser-side page cache kept a fingerprinted page past its 10-min TTL | header → **Clear cache**, or any finished run auto-invalidates pages within seconds |
| `database is locked` occurs when running the CLI and server simultaneously for the same `data/dir` | both processes write simultaneously (WAL usually absorbs it) | don't run a CLI fetch while a UI-triggered run is active; the `GET /api/pipeline` call tells you when the pipeline is busy |
| UI not reachable from another machine on my LAN | the server deliberately binds loopback (`127.0.0.1`) for safety | start with `--host 0.0.0.0` explicitly — data on your LAN has no authentication |
| Windows: `'npm' is not recognized…` during auto-install | Node/npm not on PATH in that shell | fix PATH or run `npm install` manually, then rerun |

Still stuck? `npm test` must pass on a healthy checkout (13/13). If tests pass,
the problem is environmental: Node version, network access to play.google.com, or
permissions on `data/`.

---

## 14 · Extending the tool — recipes for a junior dev

### Run the tests
```bash
npm install   # once, if node_modules is absent
npm test      # 13 tests: parsing, storage layer, API behavior — no network needed
node --test test/normalize.test.js   # run one file only
```

The tests use temporary directories; they never touch `psbulk/data`. `rm -rf data`
is always a safe "factory reset".

### Add a new filterable column (worked example — `content_rating`)

1. **Storage** — `lib/db.js`: add the column to `SCHEMA` (`content_rating TEXT`) —
   *it's already there*, which is the point: promoted columns exist for exactly this.
2. **Fill it** — `lib/pipeline.js` → `_mapDetail`:
   `content_rating: detail.contentRating ?? null,` (already present).
3. **Filter** — `lib/db.js` → `pageApps`:
   `if (f.content_rating) { where.push('content_rating = ?'); args.push(f.content_rating); }`
4. **API** — `lib/server.js` → `argsFromQuery`: `content_rating: q.get('content_rating') || ''`.
5. **UI** — `public/index.html`: add a `<select>` in the toolbar, a `state` field,
   read/write it in `readUrl`/`syncUrl`/`rowParams`, and append it to `exportUrl`.
6. **Test** — extend `test/db.test.js` asserting the filter narrows results.

That six-touchpoint pattern (schema → mapper → editorial column(s) → API arg → API
field → UI) is how *every* cross-layer feature in this codebase is shaped.

### Add a sortable column
Add the DB column name to the `SORTABLE` set in `lib/db.js`; if the public name
differs, add an entry to `ROW_ALIASES` (db) and `SORT_ALIASES` (server). Then add
a table header cell with `class="sortable"` and `data-sort="…"` in the UI — plus
an entry in the UI's own `SORTABLE` list, and an option in the grid Sort dropdown.

### Add a new metadata field end-to-end
Column in `SCHEMA`; mapping in `_mapDetail`; exposed name in `rowSelectList`
(aliased per the public contract) and/or `detail()`; add to `CSV_COLUMNS` if you want
it in exports; render in the UI drawer/popup as needed; bump `meta.schema_version`
and write a real migration (e.g. `ALTER TABLE apps ADD COLUMN x` guarded by the
stored version) if you ship this to users with existing caches.

### Change politeness / throughput defaults
`DEFAULT_FLAGS` in `lib/pipeline.js` (worker count, review count, screenshot caps)
and the pacing/cooldown constants in `lib/scraper.js`'s constructor. Keep the
scraper-layer backoff intact — it is the only thing between you and a ban.

### Debugging tips
- One app behaving strangely? `curl localhost:3269/api/apps/com.example.app | jq .`
  exposes exactly what was stored, including the `raw` Play document.
- Increase visibility at plan time: `node app.js --dry-run` prints the buckets.
- The enthusiast's shortcut: use the UI bulk panel with `com.spotify.music` to
  test small (real ids): submit, wait for the progress bar, refresh.

---

## 15 · FAQ

**Is the ids.txt file the only input?** No — `--ids anyfile.txt` or the UI Bulk
lookup panel accepts pasted ids (any separator style), and adds them to the same
cache (pipeline re-runs never duplicate work).

**Two ids.txt files with overlapping ids?** Fine. Cache is deduplicated by id;
the second run fetches nothing for the overlap (that IS the cache diff).

**Can the UI trigger a run with no ids.txt?** Yes — Bulk lookup bypasses ids.txt
entirely (source is recorded as `ui` in runs history).

**Do I need to restart the server...** — ...after a CLI fetch? No. The API reads
SQLite live; refresh the browser to see new apps. The CLI and server coexist via
WAL mode. Only code changes require a restart.

**Does delet­ing `ids.txt` lose data?** No — your data is `data/cache.db` +
`data/assets/`. ids.txt is only an input queue.

**Is there any risk of `rm -rf data`-style data loss?** Only by literally deleting
`data/` — which resets to a fresh cache (a legitimate, documented action).

**Why does the same app come back from the API when queried twice in the UI?**
The UI fetches once and caches in localStorage (10-minute TTL) via the same
fingerprinted key: the `(apps_total, last_run_id, finished_at)` fingerprint
changes after each new fetch, so pills of stale data are bounded.

---

*Last verified end-to-end against the state of the repo at the time of writing —
13/13 unit tests passing, 20 apps from a real `appid.txt` ingested at `full` level,
all API endpoints exercised, including grid view, animated detail popups and
bulk UI-triggered lookups.*
