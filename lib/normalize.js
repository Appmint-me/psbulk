'use strict';

/**
 * Input normalization for Play Store app ids and count strings.
 * Pure functions only — fully unit-testable, no I/O.
 */

// A valid Android package id: dot-separated segments, each starting with a letter,
// followed by letters/digits/underscores. At least two segments.
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;

// Pull the id out of things like:
//   https://play.google.com/store/apps/details?id=com.foo.bar&hl=en
//   market://details?id=com.foo.bar
//   ...?id=com.foo.bar
const URL_ID_RE = /(?:play\.google\.com\/store\/apps\/details|market:\/\/details)[?/][^\s]*[?&]id=([A-Za-z0-9._]+)/i;
const GENERIC_ID_RE = /\bid=([A-Za-z0-9._]+)/i;

/**
 * Normalize one raw line/token into either a valid appId or a rejection reason.
 * @param {string} raw
 * @returns {{valid: boolean, appId?: string, reason?: string}}
 */
function normalizeIdToken(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return { valid: false, reason: 'empty' };

  // tolerate CSV-style wrapping quotes: "com.foo.bar" / 'com.foo.bar'
  s = s.replace(/^(["'`])+/, '').replace(/(["'`])+$/, '').trim();
  if (!s) return { valid: false, reason: 'empty' };

  // strip comments: "com.foo  # some note" -> "com.foo"
  const hashIdx = s.indexOf('#');
  if (hashIdx > 0) s = s.slice(0, hashIdx).trim();

  let appId = s;
  const urlMatch = s.match(URL_ID_RE) || (s.includes('id=') ? s.match(GENERIC_ID_RE) : null);
  if (urlMatch) appId = urlMatch[1];

  if (!appId || !PACKAGE_RE.test(appId)) {
    return { valid: false, reason: `not a valid app id: "${s.slice(0, 80)}"` };
  }
  return { valid: true, appId };
}

/**
 * Parse one chunk (a line or a pasted element). If the chunk as a whole is a
 * valid id, take it. Otherwise split it on separators — this supports both
 * "one id per line" files and comma/separated pastes, while junk prose lines
 * produce ONE invalid report, not one per word.
 */
function parseChunk(chunk, ids, seen, invalid) {
  const line = String(chunk).trim();
  if (!line || line.startsWith('#')) return;
  const whole = normalizeIdToken(line);
  if (whole.valid) {
    if (!seen.has(whole.appId)) { seen.add(whole.appId); ids.push(whole.appId); }
    return;
  }
  // whole line is not an id — maybe it's "id1, id2" or URL + comment; try splitting
  const results = line
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map((p) => ({ raw: p, ...normalizeIdToken(p) }));
  const valid = results.filter((r) => r.valid);
  if (valid.length) {
    for (const v of valid) {
      if (!seen.has(v.appId)) { seen.add(v.appId); ids.push(v.appId); }
    }
    for (const b of results.filter((r) => !r.valid)) {
      invalid.push({ raw: b.raw, reason: b.reason });
    }
    return;
  }
  invalid.push({ raw: line.slice(0, 120), reason: whole.reason });
}

/**
 * Accepts either a big text blob (ids.txt content, UI textarea) or an array of ids.
 * Returns unique valid ids in first-seen order + the invalid ones with reasons.
 * @param {string|string[]} input
 * @returns {{ids: string[], invalid: Array<{raw: string, reason: string}>}}
 */
function parseIds(input) {
  const chunks = Array.isArray(input) ? input : String(input).split(/\r?\n/);
  const seen = new Set();
  const ids = [];
  const invalid = [];
  for (const chunk of chunks) {
    parseChunk(chunk, ids, seen, invalid);
  }
  return { ids, invalid };
}

/**
 * Parse an install-count string ("10,000,000+" / "10M+" / "1.5B+") to a numeric floor.
 * The scraper already provides minInstalls, but this is used as a fallback and in tests.
 * @param {string} s
 * @returns {number|null}
 */
function parseInstallFloor(s) {
  if (s == null) return null;
  if (typeof s === 'number') return Math.floor(s);
  const m = String(s).trim().replace(/,/g, '').match(/^([\d.]+)\s*([kKmMbBgG]?)\s*\+?$/);
  if (!m) return null;
  const num = parseFloat(m[1]);
  if (!Number.isFinite(num)) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9, g: 1e9 }[m[2].toLowerCase()] || 1;
  return Math.floor(num * mult);
}

module.exports = { normalizeIdToken, parseIds, parseInstallFloor, PACKAGE_RE };
