'use strict';

/**
 * Image downloader for icons / headers / screenshots.
 *
 * Storage is CONTENT-ADDRESSED: the file name is sha1(original URL) — dedupes
 * automatically, guarantees unique names at any scale, and keeps the DB/dir
 * consistent even if the same asset appears for multiple apps or runs.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 5 * 1024 * 1024; // 5MB per image
const EXT_BY_TYPE = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class AssetStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  async _downloadOne(url, tries = 2) {
    for (let i = 1; i <= Math.max(1, tries); i++) {
      try {
        const res = await fetch(url, {
          redirect: 'follow',
          headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        const ext = EXT_BY_TYPE[type];
        if (!ext) throw new Error(`unsupported content-type "${type}"`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error('empty body');
        if (buf.length > MAX_BYTES) throw new Error(`too large (${buf.length} bytes)`);
        const name = `${crypto.createHash('sha1').update(url).digest('hex')}.${ext}`;
        const tmp = path.join(this.dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, path.join(this.dir, name));
        return { local_path: `/assets/${name}`, bytes: buf.length };
      } catch (e) {
        if (i === Math.max(1, tries) || /unsupported content-type|too large/.test(String(e.message))) {
          return { error: `${url}: ${e.message}` };
        }
        await sleep(jitterBackoff(i));
      }
    }
    return { error: `${url}: download failed` };
  }

  async downloadMany(jobs) {
    // jobs: [{kind, url}] -> [{kind, url, local_path?, bytes?, error?}]
    const out = [];
    const concurrency = 3;
    let i = 0;
    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (i < jobs.length) {
        const job = jobs[i++];
        const r = await this._downloadOne(job.url);
        out.push({ kind: job.kind, url: job.url, ...r });
      }
    });
    await Promise.all(workers);
    return out;
  }

  walk() {
    return fs.readdirSync(this.dir).filter((f) => !f.startsWith('.tmp-'));
  }

  sizeOnDisk() {
    let total = 0;
    for (const f of this.walk()) {
      try { total += fs.statSync(path.join(this.dir, f)).size; } catch { /* raced */ }
    }
    return total;
  }
}

function jitterBackoff(attempt) {
  return 800 * Math.pow(2, attempt) * (0.75 + Math.random() * 0.5);
}

module.exports = { AssetStore };
