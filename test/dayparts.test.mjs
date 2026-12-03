import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DAYPARTS, DaypartScheduler, describeProfile } from '../lib/dayparts.mjs';

const SHOWS = [
  ['totally-spies', 'Totally Spies'], ['happy-together', 'Happy Together'], ['nana', 'Nana'],
  ['paradise-kiss', 'Paradise Kiss'], ['gossip-girl', 'Gossip Girl'], ['sex-and-city', 'Sex and the City'],
  ['daria', 'Daria'], ['hey-arnold', 'Hey Arnold'], ['over-garden-wall', 'Over the Garden Wall'],
  ['sailor-moon', 'Sailor Moon'],
];

function episodes({ perShow = 20, duration = 600 } = {}) {
  return SHOWS.flatMap(([showId, showTitle]) => Array.from({ length: perShow }, (_, index) => ({
    id: `${showId}-${String(index + 1).padStart(3, '0')}`,
    number: index + 1,
    episode: index + 1,
    season: showId === 'gossip-girl' ? 2 : 1,
    title: `Episode ${index + 1}`,
    duration,
    showId,
    showTitle,
  })));
}

const atRome = (dateTime, offset) => Date.parse(`${dateTime}${offset}`);

test('selects distinct weekday and weekend blocks from Rome wall time', () => {
  const source = episodes({ duration: 1 });
  const at = (dateTime, offset) => {
    const epoch = atRome(dateTime, offset);
    return new DaypartScheduler({ episodes: source, epoch }).at(epoch).block.id;
  };
  assert.equal(at('2026-01-05T02:00:00', '+01:00'), 'weekday-overnight');
  assert.equal(at('2026-01-05T14:00:00', '+01:00'), 'weekday-afternoon');
  assert.equal(at('2026-01-10T08:00:00', '+01:00'), 'weekend-morning');
});

test('preserves a full episode across the hour and starts the next block within ten minutes', () => {
  const epoch = atRome('2026-01-05T20:40:00', '+01:00');
  const scheduler = new DaypartScheduler({
    episodes: episodes({ duration: 1500 }),
    epoch,
  });
  const start = scheduler.at(epoch, 3);
  assert.equal(start.current.blockId, 'weekday-evening');
  assert.equal(start.current.end, epoch + 1500_000);
  assert.equal(start.upcoming[0].start, atRome('2026-01-05T21:05:00', '+01:00'));
  assert.equal(start.upcoming[0].blockId, 'weekday-prime');
  assert.deepEqual(scheduler.at(start.upcoming[0].start).current, start.upcoming[0]);
});

test('picks a shorter episode to reach the hour or overruns by 15 minutes without a gap', () => {
  const epoch = atRome('2026-01-05T20:45:00', '+01:00');
  const boundary = atRome('2026-01-05T21:00:00', '+01:00');
  const source = episodes({ duration: 1800 }).map(ep => ep.showId === 'daria' ? { ...ep, duration: 895.125 } : ep);
  const shorter = new DaypartScheduler({ episodes: source, epoch }).at(epoch, 2);
  assert.equal(shorter.current.id, 'daria-001');
  assert.equal(shorter.upcoming[0].start, boundary);
  assert.equal(shorter.upcoming[0].blockId, 'weekday-prime');
  const overrun = new DaypartScheduler({ episodes: episodes({ duration: 1800 }), epoch }).at(epoch, 2);
  assert.equal(overrun.current.blockId, 'weekday-evening');
  assert.equal(overrun.current.end, boundary + 15 * 60_000);
  assert.equal(overrun.upcoming[0].start, overrun.current.end);
  assert.equal(overrun.upcoming[0].blockId, 'weekday-prime');
});

test('aligns fractional source durations and an off-grid activation time', () => {
  const epoch = atRome('2026-01-05T14:01:07', '+01:00');
  const scheduler = new DaypartScheduler({ episodes: episodes({ perShow: 40, duration: 1496.834 }), epoch });
  const { current, upcoming } = scheduler.at(epoch, 40);
  assert.equal(current, null);
  assert.equal(upcoming[0].start, atRome('2026-01-05T14:05:00', '+01:00'));
  upcoming.forEach((item, index) => {
    assert.equal(item.start % 300_000, 0);
    if (index) assert.equal(item.start - upcoming[index - 1].start, 25 * 60_000);
  });
});

test('continues each show chronologically from a saved starting episode', () => {
  const scheduler = new DaypartScheduler({
    episodes: episodes({ duration: 1 }),
    epoch: atRome('2026-01-05T19:00:00', '+01:00'),
    startEpisodes: { 'happy-together': 'happy-together-007' },
  });
  const result = scheduler.at(scheduler.epoch, 10);
  assert.equal(result.current.id, 'happy-together-007');
  assert.equal(result.upcoming.find(item => item.showId === 'happy-together').id, 'happy-together-008');
  assert.equal(result.current.showId, 'happy-together');
});

test('avoids a second weekly wrap when other shows can air and wraps in order when necessary', () => {
  const source = episodes({ perShow: 40 }).filter(ep => ep.showId !== 'paradise-kiss' || ep.episode <= 2);
  const epoch = atRome('2026-01-05T21:00:00', '+01:00');
  const startEpisodes = { 'paradise-kiss': 'paradise-kiss-002' };
  const scheduler = new DaypartScheduler({ episodes: source, epoch, startEpisodes });
  const result = scheduler.at(epoch, 100);
  const airings = [result.current, ...result.upcoming].filter(item => item.showId === 'paradise-kiss');
  assert.deepEqual(airings.map(item => item.episode), [2, 1, 2]);

  const limited = new DaypartScheduler({ episodes: source.filter(ep => ep.showId === 'paradise-kiss'), epoch, startEpisodes });
  const only = limited.at(epoch, 6);
  assert.deepEqual([only.current, ...only.upcoming].map(item => item.episode), [2, 1, 2, 1, 2, 1]);
});

test('rejects invalid and unrepresentably large episode durations', () => {
  const base = { id: 'invalid', showId: 'daria', showTitle: 'Daria', title: 'Invalid', duration: 0 };
  assert.throws(() => new DaypartScheduler({ episodes: [base], epoch: 0 }), /finite positive duration/);
  assert.throws(() => new DaypartScheduler({ episodes: [{ ...base, duration: Number.MAX_VALUE }], epoch: 0 }), /too large/);
});

test('exceeds soft caps to keep airing, alternates shows and preserves the Garden Wall daily limit', () => {
  const allEpisodes = episodes({ perShow: 40 }).filter(ep => ep.showId !== 'paradise-kiss' || ep.episode <= 12);
  const scheduler = new DaypartScheduler({
    episodes: allEpisodes,
    epoch: atRome('2026-01-05T02:00:00', '+01:00'),
  });
  const result = scheduler.at(scheduler.epoch, 200);
  const counts = new Map();
  const previous = new Map();
  let gardenWall = 0;
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' });
  for (const item of [result.current, ...result.upcoming]) {
    const date = fmt.format(item.start);
    const key = `${date}/${item.showId}`;
    const blockKey = `${date}/${item.blockId}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    assert.notEqual(previous.get(blockKey), item.showId);
    previous.set(blockKey, item.showId);
    if (item.showId === 'over-garden-wall') {
      assert.equal(count, 1, key);
      gardenWall++;
    }
  }
  assert.ok(gardenWall > 0);
  assert.ok([...counts].some(([key, count]) => !key.endsWith('/over-garden-wall') && count > 6));

  const standby = new DaypartScheduler({
    episodes: allEpisodes.filter(ep => ep.showId === 'over-garden-wall'),
    standbyEpisodes: allEpisodes.filter(ep => ep.showId === 'daria'),
    epoch: scheduler.epoch,
  }).at(scheduler.epoch, 6);
  assert.equal(standby.current.showId, 'over-garden-wall');
  assert.ok(standby.upcoming.every(item => item.showId === 'daria'));
  assert.equal(standby.upcoming[0].start, standby.current.end);
});

test('keeps seven real-shaped days within the ident gap and season limits', () => {
  const shapes = {
    'totally-spies': [130, 1279.600, 1300.840], 'happy-together': [343, 1250.221, 1284.138, 4033.602],
    nana: [47, 1335.167, 1339.004], 'paradise-kiss': [12, 1349.856, 1364.064],
    'gossip-girl': [47, 2555.641, 2552.304], 'sex-and-city': [94, 1627.968, 2148.512, 1298.880],
    daria: [65, 1309.308, 1289.580, 1189.146], 'hey-arnold': [99, 1429.840, 1414.480, 2755.589],
    'over-garden-wall': [10, 674.528, 693.504], 'sailor-moon': [46, 1447.792, 1448.292],
  };
  const source = episodes({ perShow: 343 }).flatMap(ep => {
    const [count, ...durations] = shapes[ep.showId];
    if (ep.episode > count) return [];
    return [{ ...ep, duration: durations[(ep.episode - 1) % durations.length] }];
  });
  for (const [showId, season] of [['gossip-girl', 4], ['sailor-moon', 4]]) {
    const sample = source.find(ep => ep.showId === showId);
    source.push({ ...sample, id: `${showId}-excluded-${season}`, season });
  }
  const epoch = atRome('2026-11-30T00:00:00', '+01:00');
  const end = atRome('2026-12-07T00:00:00', '+01:00');
  const { current, upcoming } = new DaypartScheduler({ episodes: source, epoch }).at(epoch, 1024);
  const airings = [current, ...upcoming];
  assert.ok(airings.at(-1).start >= end, 'the forecast must cover the whole week');
  const week = airings.filter(item => item.start < end);
  assert.ok(week.length > 300);
  assert.ok(week.every(item => !item.id.includes('-excluded-')));
  const gaps = week.slice(1).map((item, index) => item.start - week[index].end);
  assert.ok(Math.min(...gaps) >= 0, 'episodes must not overlap');
  assert.ok(Math.max(...gaps) <= 10 * 60_000, 'no ident may exceed 10 minutes');
  assert.ok(gaps.filter(gap => gap <= 5 * 60_000).length / gaps.length >= 0.99,
    'at least 99% of idents must be five minutes or shorter');
});

test('uses Rome wall clock across both DST transitions', () => {
  const source = episodes({ duration: 600 });
  const spring = new DaypartScheduler({ episodes: source, epoch: Date.parse('2026-03-29T00:55:00Z') });
  const springResult = spring.at(Date.parse('2026-03-29T00:55:00Z'), 2);
  assert.equal(springResult.block.id, 'weekend-late-night');
  assert.equal(springResult.upcoming[0].blockId, 'weekend-overnight');
  assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' })
    .format(springResult.upcoming[0].start), '03');
  assert.equal(springResult.upcoming[0].start, Date.parse('2026-03-29T01:05:00Z'));

  const autumn = new DaypartScheduler({ episodes: source, epoch: Date.parse('2026-10-25T00:55:00Z') });
  const autumnResult = autumn.at(Date.parse('2026-10-25T00:55:00Z'), 2);
  assert.equal(autumnResult.block.id, 'weekend-overnight');
  assert.equal(autumnResult.upcoming[0].blockId, 'weekend-overnight');
  assert.equal(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' })
    .format(autumnResult.upcoming[0].start), '02');
  assert.equal(autumnResult.upcoming[0].start, Date.parse('2026-10-25T01:05:00Z'));
  for (const scheduler of [spring, autumn]) {
    const schedule = scheduler.at(scheduler.epoch, 60);
    for (const item of [schedule.current, ...schedule.upcoming]) assert.equal(item.start % 300_000, 0);
  }
});

test('returns deterministic results for a 1024-item lookahead and restart', () => {
  const source = episodes({ perShow: 8, duration: 1200 });
  const epoch = atRome('2026-01-09T18:00:00', '+01:00');
  const first = new DaypartScheduler({ episodes: source, epoch }).at(epoch, 1024);
  const afterRestart = new DaypartScheduler({ episodes: source, epoch }).at(epoch, 1024);
  assert.equal(first.upcoming.length, 1023);
  assert.deepEqual(first.current, afterRestart.current);
  assert.deepEqual(first.upcoming, afterRestart.upcoming);
  assert.equal(first.mode, 'dayparts');
  assert.equal(first.block.title, 'Домой к Букиным');
});

test('exposes concise weekday and weekend editorial windows', () => {
  const description = describeProfile();
  assert.equal(description.filter(part => part.days === 'weekday').length, DEFAULT_DAYPARTS.weekday.length);
  assert.equal(description.find(part => part.id === 'weekend-prime').title, 'Неоновая ночь');
  assert.equal(description.find(part => part.id === 'weekend-evening').startHour, 18);
  for (const part of description.filter(part => !part.id.endsWith('prime'))) {
    assert.ok(!part.shows.some(showId => ['nana', 'paradise-kiss', 'gossip-girl'].includes(showId)));
  }
  assert.deepEqual(description.find(part => part.id === 'weekday-afternoon').shows,
    ['pokemon', 'totally-spies', 'sailor-moon', 'cardcaptor-sakura', 'hey-arnold', 'daria']);
  assert.deepEqual(description.find(part => part.id === 'weekend-day').shows,
    ['pokemon', 'totally-spies', 'sailor-moon', 'utena', 'hey-arnold', 'daria']);
});

test('checkpoints keep a bounded buffer after a 1024-item lookahead and still resume identically', () => {
  const source = episodes({ perShow: 8, duration: 1200 });
  const epoch = atRome('2026-01-09T18:00:00', '+01:00');
  const original = new DaypartScheduler({ episodes: source, epoch });
  const now = epoch + 8 * 60 * 60 * 1000;
  const before = original.at(now, 1024);
  const snapshot = JSON.parse(JSON.stringify(original.checkpoint(now)));
  assert.ok(snapshot.items.length <= 64);
  assert.ok(snapshot.history.length <= 48);

  const restored = new DaypartScheduler({ episodes: source, epoch, checkpoint: snapshot });
  assert.equal(restored.checkpointRestored, true);
  const after = restored.at(now, 1024);
  assert.deepEqual(after.current, before.current);
  assert.deepEqual(after.upcoming, before.upcoming);
});

test('checkpoint resumes the same Rome schedule after a 14-day sleep across DST and date changes', () => {
  const source = episodes({ perShow: 20, duration: 600 });
  const epoch = atRome('2026-03-22T00:00:00', '+01:00');
  const checkpointAt = epoch + 3 * 60 * 60 * 1000;
  const now = atRome('2026-04-05T00:00:00', '+02:00');
  assert.ok(now - checkpointAt > 13 * 24 * 60 * 60 * 1000);

  const uninterrupted = new DaypartScheduler({ episodes: source, epoch });
  const expected = uninterrupted.at(now, 1024);
  const saved = new DaypartScheduler({ episodes: source, epoch });
  const snapshot = JSON.parse(JSON.stringify(saved.checkpoint(checkpointAt)));
  const restored = new DaypartScheduler({ episodes: source, epoch, checkpoint: snapshot });
  assert.equal(restored.checkpointRestored, true);
  const actual = restored.at(now, 1024);
  assert.deepEqual(actual.current, expected.current);
  assert.deepEqual(actual.upcoming, expected.upcoming);
  assert.equal(actual.phase, expected.phase);
  assert.equal(actual.block.id, expected.block.id);

  const formatDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const gardenWallByDate = new Map();
  for (const item of [actual.current, ...actual.upcoming]) {
    if (item.showId === 'over-garden-wall') {
      const date = formatDate.format(item.start);
      gardenWallByDate.set(date, (gardenWallByDate.get(date) ?? 0) + 1);
    }
  }
  for (const count of gardenWallByDate.values()) assert.equal(count, 1);
});

test('ignores a corrupt checkpoint and rebuilds deterministically from epoch', () => {
  const source = episodes({ perShow: 8, duration: 1200 });
  const epoch = atRome('2026-01-09T18:00:00', '+01:00');
  const original = new DaypartScheduler({ episodes: source, epoch });
  const valid = original.checkpoint(epoch);
  const corrupt = JSON.parse(JSON.stringify(valid));
  corrupt.items[0].start += 1;

  const recovered = new DaypartScheduler({ episodes: source, epoch, checkpoint: corrupt });
  assert.notEqual(recovered.checkpointRestored, true);
  const expected = new DaypartScheduler({ episodes: source, epoch }).at(epoch, 16);
  const actual = recovered.at(epoch, 16);
  assert.deepEqual(actual.current, expected.current);
  assert.deepEqual(actual.upcoming, expected.upcoming);
});

test('forecasting a future boundary keeps the current episode readable',()=>{
  const epoch=Date.parse('2026-11-13T00:00:00+01:00');
  const scheduler=new DaypartScheduler({episodes:episodes(),epoch});
  const before=scheduler.at(epoch+1000,8);
  scheduler.at(before.current.end+8000,1024);
  const after=scheduler.at(epoch+1000,8);
  assert.deepEqual(after.current,before.current);
  assert.deepEqual(after.upcoming,before.upcoming);
  const snapshot=scheduler.checkpoint(epoch+1000);
  const restored=new DaypartScheduler({episodes:episodes(),epoch,checkpoint:JSON.parse(JSON.stringify(snapshot))});
  assert.equal(restored.checkpointRestored,true);
  assert.deepEqual(restored.at(epoch+1000,8).current,before.current);
});

const romeHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' });

test('hard show limits apply to fallback filler: Gossip Girl never starts before 21:00 Rome', () => {
  // No planned daytime show exists, so the scheduler falls back to whatever is available.
  const source = episodes({ perShow: 30, duration: 600 }).filter(ep => ['gossip-girl', 'nana'].includes(ep.showId));
  const epoch = atRome('2026-12-06T08:00:00', '+01:00');
  const result = new DaypartScheduler({ episodes: source, epoch }).at(epoch + 3_600_000, 400);
  const gossip = [result.current, ...result.upcoming].filter(item => item?.showId === 'gossip-girl');
  assert.ok(gossip.length > 0);
  for (const item of gossip) assert.ok(Number(romeHour.format(item.start)) >= 21, new Date(item.start).toISOString());
});

test('Gossip Girl episodes fit wholly between 21:00 and local midnight', () => {
  const source = episodes({ perShow: 30, duration: 1 }).filter(ep => ep.showId === 'gossip-girl')
    .map(ep => ({ ...ep, duration: 1200 }));
  const late = atRome('2026-12-06T23:50:00', '+01:00');
  const scheduler = new DaypartScheduler({ episodes: source, epoch: late });
  const onAir = scheduler.at(late, 8);
  assert.equal(onAir.current, null);
  assert.equal(onAir.phase, 'bumper');
  assert.equal(onAir.upcoming[0].start, atRome('2026-12-07T21:00:00', '+01:00'));

  const until = atRome('2026-12-08T00:00:00', '+01:00');
  const airings = scheduler.airingsThrough(until).filter(item => item.showId === 'gossip-girl');
  assert.ok(airings.length > 0);
  const dateParts = time => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(time).map(part => [part.type, part.value]));
  for (const item of airings) {
    const first = dateParts(item.start);
    const last = dateParts(item.end - 1);
    assert.ok(Number(first.hour) >= 21, new Date(item.start).toISOString());
    assert.ok(Number(last.hour) >= 21, new Date(item.end - 1).toISOString());
    assert.deepEqual([first.year, first.month, first.day], [last.year, last.month, last.day], item.id);
  }

  // A faithful future entry from an old checkpoint must be rejected if its last frame
  // crosses midnight, even though its start is inside the previous allowed hour.
  const checkpointAt = atRome('2026-12-06T23:40:00', '+01:00');
  const checkpointScheduler = new DaypartScheduler({ episodes: source, epoch: checkpointAt });
  const episode = source[0];
  const part = DEFAULT_DAYPARTS.weekend.find(entry => entry.id === 'weekend-night-guest');
  const start = atRome('2026-12-06T23:50:00', '+01:00');
  const checkpoint = {
    schema: 3, fingerprint: checkpointScheduler.fingerprint, at: checkpointAt, resumeAt: checkpointAt,
    history: [],
    items: [{
      id: episode.id, number: episode.number, title: episode.title, duration: episode.duration, start,
      end: start + episode.duration * 1000, showId: episode.showId, showTitle: episode.showTitle,
      season: episode.season, episode: episode.episode, blockTitle: part.title, blockId: part.id,
    }],
  };
  const restored = new DaypartScheduler({ episodes: source, epoch: checkpointAt, checkpoint });
  assert.equal(restored.checkpointRestored, undefined);
});

test('when no show is allowed the slot stays empty for the interstitial until the window opens', () => {
  const source = episodes({ perShow: 30, duration: 600 }).filter(ep => ep.showId === 'gossip-girl');
  const epoch = atRome('2026-12-06T10:00:00', '+01:00');
  const result = new DaypartScheduler({ episodes: source, epoch }).at(epoch + 60_000, 3);
  assert.equal(result.current, null);
  assert.equal(result.phase, 'bumper');
  assert.equal(result.upcoming[0].start, atRome('2026-12-06T21:00:00', '+01:00'));
});

test('a saved checkpoint with a barred future airing is regenerated instead of restored', () => {
  const source = episodes({ perShow: 30, duration: 600 });
  const epoch = atRome('2026-12-06T09:00:00', '+01:00');
  const snapshot = JSON.parse(JSON.stringify(new DaypartScheduler({ episodes: source, epoch }).checkpoint(epoch)));
  const gossip = source.find(ep => ep.showId === 'gossip-girl');
  const slot = snapshot.items[3];
  // A faithful airing that only breaks the hard 21:00 limit, as in an old checkpoint.
  snapshot.items[3] = {
    id: gossip.id, number: gossip.number, title: gossip.title, duration: gossip.duration, start: slot.start,
    end: slot.start + gossip.duration * 1000, showId: gossip.showId, showTitle: gossip.showTitle,
    season: gossip.season, episode: gossip.episode, blockTitle: slot.blockTitle, blockId: slot.blockId,
  };
  assert.ok(Number(romeHour.format(slot.start)) < 21);
  const restored = new DaypartScheduler({ episodes: source, epoch, checkpoint: snapshot });
  assert.equal(restored.checkpointRestored, undefined);
});

test('over 90 modelled days the checkpoint stays bounded and resumes exactly', () => {
  const source = episodes({ perShow: 40, duration: 1300 });
  const epoch = atRome('2026-01-05T00:00:00', '+01:00');
  let scheduler = new DaypartScheduler({ episodes: source, epoch });
  const reference = new DaypartScheduler({ episodes: source, epoch });
  let sizes = [];
  let snapshot = null;
  for (let hour = 0; hour <= 90 * 24; hour += 6) {
    const now = epoch + hour * 3_600_000;
    if (snapshot) scheduler = new DaypartScheduler({ episodes: source, epoch, checkpoint: snapshot });
    scheduler.at(now, 1024);
    snapshot = JSON.parse(JSON.stringify(scheduler.checkpoint(now)));
    sizes.push(JSON.stringify(snapshot).length);
    if (snapshot.history.length > 48 || snapshot.items.length > 64) assert.fail('checkpoint buffers must be bounded');
  }
  assert.ok(Math.max(...sizes) < 80_000, `max size ${Math.max(...sizes)}`);
  assert.ok(sizes.at(-1) < sizes[10] * 1.5);
  const now = epoch + 90 * 24 * 3_600_000 + 12345;
  const expected = reference.at(now, 500);
  const actual = new DaypartScheduler({ episodes: source, epoch, checkpoint: snapshot }).at(now, 500);
  assert.deepEqual(actual.current, expected.current);
  assert.deepEqual(actual.upcoming, expected.upcoming);
});
