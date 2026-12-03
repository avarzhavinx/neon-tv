import test from 'node:test';
import assert from 'node:assert/strict';
import { SIGNS, banks, generateHoroscope, horoscopeForDate, horoscopeDateKey } from '../lib/horoscope.mjs';

test('defines twelve signs with stable ids and Russian names', () => {
  assert.equal(SIGNS.length, 12);
  assert.deepEqual(SIGNS.map(item => item.id), ['aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo', 'libra', 'scorpio', 'sagittarius', 'capricorn', 'aquarius', 'pisces']);
  assert.equal(SIGNS[0].name, 'Овен');
  assert.equal(SIGNS[11].name, 'Рыбы');
});

test('a horoscope is deterministic for the same date and sign', () => {
  const first = generateHoroscope('2026-12-02', 'aries');
  const second = generateHoroscope('2026-12-02', 'aries');
  assert.deepEqual(first, second);
  for (const slot of ['mood', 'love', 'work', 'health', 'tip']) assert.ok(first[slot].length > 0, slot);
});

test('different signs and dates produce different, varied readings', () => {
  const dayA = horoscopeForDate(Date.UTC(2026, 11, 2, 12));
  const dayB = horoscopeForDate(Date.UTC(2026, 11, 3, 12));
  assert.equal(dayA.signs.length, 12);
  const readingsA = dayA.signs.map(item => `${item.mood}|${item.love}|${item.work}|${item.health}|${item.tip}`);
  assert.equal(new Set(readingsA).size, 12, 'all twelve signs differ within a single day');
  const acrossDays = new Set([...readingsA, ...dayB.signs.map(item => `${item.mood}|${item.love}|${item.work}|${item.health}|${item.tip}`)]);
  assert.ok(acrossDays.size > 12, 'readings vary across days too');
});

test('the phrase banks are large enough to avoid weekly repetition', () => {
  for (const [slot, bank] of Object.entries(banks)) {
    assert.ok(Array.isArray(bank), slot);
    assert.ok(bank.length >= 25, `${slot} has ${bank.length} phrases, want >= 25`);
    assert.ok(bank.every(phrase => typeof phrase === 'string' && phrase.length > 0), `${slot} phrases are non-empty`);
  }
});

test('the advice bank references NEON TV at least once', () => {
  assert.ok(banks.tip.some(tip => /NEON TV|Skins|неон|эфир/i.test(tip)));
});

test('the date key follows the Rome timezone', () => {
  assert.equal(horoscopeDateKey(Date.UTC(2026, 11, 2, 23, 30)), '2026-12-03', 'after midnight Rome rolls over to the next day');
});

test('unknown sign ids fall back to the first sign instead of crashing', () => {
  const reading = generateHoroscope('2026-12-02', 'unknown');
  assert.equal(reading.sign, 'aries');
  assert.equal(reading.name, 'Овен');
});
