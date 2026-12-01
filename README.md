# psbulk — bulk Play Store metadata lookup

Cache-aware bulk harvester for Google Play app metadata: give it a file of app
ids, it fetches each app's metadata (+reviews, icons, screenshots, developer
catalog), stores it once locally, and serves a searchable web UI over it.
Re-runs only touch ids it has never seen.

```bash
cd psbulk
node app.js            # run: reads ids.txt, asks basic/standard/full, fetches new ids
node app.js --dry-run   # preview the plan without any network traffic
node app.js --serve     # browse everything → http://localhost:3269
```

Requires Node ≥ 22.5 (built-in SQLite — zero native dependencies). The single
required dependency auto-installs on first run. `npm test` runs the offline
test suite.

## 📖 Full documentation

**Everything — every flag, the architecture, module-by-module internals, the
complete API reference, the SQLite schema, scaling notes, troubleshooting, and
step-by-step extension recipes for junior developers — lives in one place:**

➡️ **[MANUAL.md](./MANUAL.md)**

Quick pointers inside the manual:

| I want to… | Section |
|---|---|
| Run it / all CLI flags + recipes | §3, §4 |
| Understand fetch levels & install-count truth | §5 |
| Understand the cache/re-run logic | §6 |
| Architecture & how each module works | §8 |
| Use the web UI / grid view / popup | §9 |
| Scale to 100k ids politely | §10 |
| SQLite schema & field reference | §11, §12 |
| Fix a problem | §13 (troubleshooting table) |
| Extend the tool as a junior dev | §14 (worked recipes) |
| FAQ | §15 |

Note: scraping Play is against Google's ToS — research tool, keep volumes sane.
