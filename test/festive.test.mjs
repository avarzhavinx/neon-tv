import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newYearCountdown, isFestiveSeason, resolveFestive, newYearInstant, badgeYear } from '../public/festive.js';
import { ASSETS } from '../lib/http-static.mjs';

const pages = ['index', 'collection', 'show', 'programme', 'control', 'portal', 'not-found'];

test('every page includes the festive stylesheet and script', () => {
  for (const page of pages) {
    const html = readFileSync(new URL(`../public/${page}.html`, import.meta.url), 'utf8');
    assert.match(html, /<link rel="stylesheet" href="\/festive\.css">/, page);
    assert.match(html, /<script type="module" src="\/festive\.js"><\/script>/, page);
  }
  assert.ok(ASSETS['/festive.css'] && ASSETS['/festive.js']);
});

test('countdown to Jan 1 00:00 in Europe/Rome', () => {
  // 2026-12-01 01:48:55 Rome (CET = UTC+1) is 30 d 22:11:05 before 2027-01-01 00:00 Rome
  const c = newYearCountdown(Date.UTC(2026, 11, 1, 0, 48, 55));
  assert.equal(c.mode, 'countdown');
  assert.equal(c.text, '🎄 До Нового года: 30 д 22:11:05');
  assert.equal(newYearInstant(2027), Date.UTC(2026, 11, 31, 23, 0, 0));
  assert.equal(newYearCountdown(Date.UTC(2026, 11, 31, 22, 59, 59)).text.endsWith('0 д 00:00:01'), true);
});

test('greeting from Jan 1 in the channel zone, not UTC', () => {
  assert.equal(newYearCountdown(Date.UTC(2026, 11, 31, 22, 59, 59)).mode, 'countdown');
  const g = newYearCountdown(Date.UTC(2026, 11, 31, 23, 0, 0));
  assert.equal(g.mode, 'greeting');
  assert.equal(g.text, '✨ С Новым 2027 годом!');
  assert.equal(badgeYear(Date.UTC(2026, 11, 1)), 2027);
  assert.equal(badgeYear(Date.UTC(2027, 0, 5)), 2027);
});

test('season runs Dec 1 to Jan 14 and URL override wins', () => {
  assert.equal(isFestiveSeason(Date.UTC(2026, 10, 30, 12)), false);
  assert.equal(isFestiveSeason(Date.UTC(2026, 11, 1, 12)), true);
  assert.equal(isFestiveSeason(Date.UTC(2027, 0, 14, 12)), true);
  assert.equal(isFestiveSeason(Date.UTC(2027, 0, 15, 12)), false);
  const summer = Date.UTC(2026, 6, 1);
  assert.deepEqual(resolveFestive({ now: summer }), { active: false, available: false });
  assert.deepEqual(resolveFestive({ now: summer, override: '1' }), { active: true, available: true });
  const winter = Date.UTC(2026, 11, 10);
  assert.deepEqual(resolveFestive({ now: winter }), { active: true, available: true });
  assert.deepEqual(resolveFestive({ now: winter, stored: '0' }), { active: false, available: true });
  assert.deepEqual(resolveFestive({ now: winter, override: '0', stored: '1' }), { active: false, available: true });
});
