'use strict';

/**
 * Thin wrapper around google-play-scraper with the operational concerns a bulk
 * harvester needs: retries with exponential backoff, error classification
 * (transient vs terminal), politeness pacing and a global cooldown when Google
 * pushes back ("Our servers are currently under heavy load" / 429 / captcha).
 *
 * All field names below were verified against google-play-scraper@10.1.4.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (base) => base * (0.75 + Math.random() * 0.5);

class ScrapeError extends Error {
  constructor(kind, message, cause) {
    super(message);
    this.kind = kind; // 'not_found' | 'blocked' | 'error'
    this.cause = cause;
  }
}

function classify(err) {
  const msg = String(err && err.message || err);
  if (/not found \(404\)/i.test(msg)) return 'not_found';
  if (/under heavy load|too many requests|429|captcha|temporarily blocked|unavailable to fetch/i.test(msg)) return 'blocked';
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|network|socket hang up/i.test(msg)) return 'blocked';
  return 'error';
}

const LEVELS = { basic: 1, standard: 2, full: 3 };

class Scraper {
  constructor(opts = {}) {
    this.country = opts.country || 'us';
    this.lang = opts.lang || 'en';
    this.minDelayMs = opts.minDelayMs ?? 250;
    this.maxDelayMs = opts.maxDelayMs ?? 550;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 45_000;
    this.blockedUntil = 0;
    this._lastRequestAt = 0;
    this._gplay = null;
  }

  _lib() {
    if (!this._gplay) {
      const m = require('google-play-scraper'); // v10+ is ESM-with-default; support both shapes
      this._gplay = m.default || m;
    }
    return this._gplay;
  }

  async _gatedThrottle() {
    const now = Date.now();
    if (this.blockedUntil > now) await sleep(this.blockedUntil - now);
    const since = Date.now() - this._lastRequestAt;
    const want = jitter(this.minDelayMs + Math.random() * (this.maxDelayMs - this.minDelayMs));
    if (since < want && this._lastRequestAt) await sleep(want - since);
    this._lastRequestAt = Date.now();
  }

  async _attempt(fn, label) {
    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      await this._gatedThrottle();
      try {
        return await fn(this._lib());
      } catch (err) {
        lastErr = err;
        const kind = classify(err);
        if (kind === 'not_found') {
          throw new ScrapeError('not_found', `${label}: ${err.message}`, err);
        }
        if (kind === 'blocked') {
          this.blockedUntil = Date.now() + this.cooldownMs * attempt;
          // retry after cooldown; final decision made by caller on last attempt
        }
        if (attempt < this.maxAttempts) {
          await sleep(jitter(1500 * Math.pow(3, attempt)));
        }
      }
    }
    const kind = classify(lastErr);
    if (kind === 'blocked') {
      throw new ScrapeError('blocked', `${label}: rate limited / blocked (${lastErr.message})`, lastErr);
    }
    throw new ScrapeError('error', `${label}: ${lastErr.message}`, lastErr);
  }

  app(appId) {
    return this._attempt((g) => g.app({ appId, country: this.country, lang: this.lang }), `app(${appId})`);
  }

  reviews(appId, num = 10) {
    return this._attempt(
      (g) => g.reviews({ appId, num, sort: g.sort.NEWEST, country: this.country, lang: this.lang }),
      `reviews(${appId})`
    );
  }

  /**
   * Developer catalog. NOTE: the scraper returns devId with '+' standing for spaces
   * ("Spotify+AB") and Play's developer page requires real spaces — verified fix.
   */
  developer(devId, num = 30) {
    const fixed = String(devId || '').replace(/\+/g, ' ').trim();
    if (!fixed) throw new ScrapeError('error', 'developer: missing devId');
    return this._attempt(
      (g) => g.developer({ devId: fixed, num, country: this.country, lang: this.lang }),
      `developer(${fixed})`
    );
  }
}

module.exports = { Scraper, ScrapeError, classify, LEVELS };
