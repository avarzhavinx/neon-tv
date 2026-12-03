import test from 'node:test';
import assert from 'node:assert/strict';
import { dayKeyOffset, weekDateKeys, entriesForDay, renderWeek } from '../public/today.js';

test('dayKeyOffset shifts ISO date keys across month and year boundaries without DST drift', () => {
  assert.equal(dayKeyOffset('2026-12-02', 0), '2026-12-02');
  assert.equal(dayKeyOffset('2026-12-02', 1), '2026-12-03');
  assert.equal(dayKeyOffset('2026-12-02', -1), '2026-12-01');
  assert.equal(dayKeyOffset('2026-12-31', 1), '2027-01-01');
  assert.equal(dayKeyOffset('2026-03-01', -1), '2026-02-28');
  assert.equal(dayKeyOffset('not-a-date', 1), null);
});

test('weekDateKeys returns exactly seven consecutive days starting at today', () => {
  const days = weekDateKeys('2026-12-02', 7);
  assert.equal(days.length, 7);
  assert.equal(days[0], '2026-12-02');
  assert.equal(days.at(-1), '2026-12-08');
});

test('entriesForDay keeps only in-day airings, de-duplicates and sorts chronologically', () => {
  const dayStart = 1_000_000, until = dayStart + 86_400_000;
  const items = [
    { id: 'b', start: dayStart + 2000, end: dayStart + 3000 },
    { id: 'a', start: dayStart + 1000, end: dayStart + 2000 },
    { id: 'a', start: dayStart + 1000, end: dayStart + 2000 },
    { id: 'past', start: dayStart - 5000, end: dayStart - 1000 },
    { id: 'future', start: until + 5000, end: until + 6000 },
  ];
  assert.deepEqual(entriesForDay({ dayStart, until, upcoming: items }, 'UTC').map(item => item.id), ['a', 'b']);
});

test('renderWeek emits one column per day, escapes titles and shows time plus label', () => {
  const zone = 'UTC';
  const at = (dateKey, hour) => Date.parse(`${dateKey}T${String(hour).padStart(2, '0')}:00:00Z`);
  const dayProgramme = (dateKey, title) => ({
    dayStart: at(dateKey, 0), until: at(dateKey, 0) + 86_400_000,
    upcoming: [{ id: 'x', showId: 'x-custom', showTitle: title, title: 'Plain', start: at(dateKey, 9), end: at(dateKey, 9) + 1800_000 }],
  });
  const days = weekDateKeys('2026-12-02', 7).map((dateKey, index) => ({
    dateKey,
    programme: index === 6 ? null : dayProgramme(dateKey, 'Totally <Spies>'),
  }));
  const html = renderWeek(days, zone);
  assert.equal((html.match(/class="week-day"/g) || []).length, 7);
  assert.ok(html.includes('<time>'), 'renders a clock for each entry');
  assert.ok(html.includes('&lt;Spies&gt;'), 'escapes angle brackets in titles');
  assert.ok(!html.includes('<Spies'), 'never emits a raw angle-bracket title');
  assert.ok(html.includes('Показов нет.'), 'renders the empty-day placeholder');
});
