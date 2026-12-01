'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { parseIds, parseInstallFloor, normalizeIdToken } = require('../lib/normalize');

test('parseIds: dedupes, skips comments and blanks, keeps order', () => {
  const input = ['com.a.b', '# comment', '', 'com.a.b', 'com.c.d'];
  const { ids, invalid } = parseIds(input);
  assert.deepStrictEqual(ids, ['com.a.b', 'com.c.d']);
  assert.strictEqual(invalid.length, 0);
});

test('parseIds: extracts ids from Play Store URLs', () => {
  const input = [
    'https://play.google.com/store/apps/details?id=com.spotify.music&hl=en',
    'market://details?id=com.whatsapp',
    'https://play.google.com/store/apps/details?id=com.instagram.android#x',
  ];
  const { ids } = parseIds(input);
  assert.deepEqual(ids, ['com.spotify.music', 'com.whatsapp', 'com.instagram.android']);
});

test('parseIds: strips CSV-style wrapping quotes', () => {
  const { ids, invalid } = parseIds([
    '"com.a.b"',          // quoted (CSV export style)
    "'com.c.d'",          // single-quoted
    'com.a.b',            // same as first -> dedupe
    '"https://play.google.com/store/apps/details?id=com.e.f&hl=en"', // quoted URL
  ]);
  assert.deepEqual(ids, ['com.a.b', 'com.c.d', 'com.e.f']);
  assert.strictEqual(invalid.length, 0);
});

test('parseIds: reports invalid ids with reasons', () => {
  const { ids, invalid } = parseIds('com.good.app\nnot a valid id!\ncom.also.good\n1abc.def\n');
  assert.deepEqual(ids, ['com.good.app', 'com.also.good']);
  assert.strictEqual(invalid.length, 2);
  assert.ok(invalid[0].reason.includes('not a valid app id'));
});

test('parseIds: splits array tokens on separators (UI textarea style)', () => {
  const { ids } = parseIds('com.a.b, com.c.d ; com.e.f\ncom.g.h');
  assert.deepEqual(ids, ['com.a.b', 'com.c.d', 'com.e.f', 'com.g.h']);
});

test('normalizeIdToken: rejects single segment, digit-led segments, bad starts', () => {
  assert.strictEqual(normalizeIdToken('com').valid, false);
  assert.strictEqual(normalizeIdToken('1com.app').valid, false);
  assert.strictEqual(normalizeIdToken('com.2nd').valid, false); // segments must start with a letter
  assert.strictEqual(normalizeIdToken('com.app2').valid, true);
  assert.strictEqual(normalizeIdToken('  com.x.y  # trailing note ').valid, true);
  assert.strictEqual(normalizeIdToken('com.x.y').appId, 'com.x.y');
});

test('parseInstallFloor: handles commas, plus, suffixes', () => {
  assert.strictEqual(parseInstallFloor('10,000,000+'), 10000000);
  assert.strictEqual(parseInstallFloor('10M+'), 10000000);
  assert.strictEqual(parseInstallFloor('1.5B'), 1500000000);
  assert.strictEqual(parseInstallFloor('500K+'), 500000);
  assert.strictEqual(parseInstallFloor(1234.7), 1234);
  assert.strictEqual(parseInstallFloor('nonsense'), null);
  assert.strictEqual(parseInstallFloor(''), null);
});
