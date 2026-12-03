import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scheduleAt, BUMPER_SECONDS, MAX_SCHEDULE_COUNT } from '../schedule.mjs';
import { SHOWS } from '../lib/catalogue.mjs';
import { buildRotation, ChannelManager } from '../lib/channel.mjs';
import { DAYPART_SCHEDULE_VERSION, DaypartScheduler, TEN_SHOW_DAYPARTS, legacyDaypartHistory, nextDaypartSlot } from '../lib/dayparts.mjs';

const episode = (showId, number, duration = 60) => ({
  id: `${showId}-${number}`, showId, number, episode: number, season: 1,
  title: `Episode ${number}`, duration,
});

test('scheduleAt wraps cycles and carries optional show metadata', () => {
  const eps = [episode('totally-spies', 1), episode('totally-spies', 2, 120)];
  const schedule = scheduleAt(eps, 1000, 1000, 2);
  assert.equal(schedule.current.showId, 'totally-spies');
  assert.equal(schedule.current.season, 1);
  assert.equal(schedule.current.episode, 1);
  assert.equal(schedule.current.showTitle, undefined);
  assert.equal(schedule.upcoming[0].start, 69000);
  assert.equal(scheduleAt(eps, 1000, 197000).current.id, eps[0].id);
});

test('scheduleAt validates finite inputs and clamps requested entry count', () => {
  const eps = [episode('totally-spies', 1)];
  assert.throws(() => scheduleAt([], 1), /Empty library/);
  for (const duration of [0, -1, NaN, Infinity]) assert.throws(() => scheduleAt([{ duration }], 1));
  assert.throws(() => scheduleAt(eps, Infinity, 1), /epoch/);
  assert.throws(() => scheduleAt(eps, 1, NaN), /now/);
  assert.throws(() => scheduleAt(eps, 1, 1, Infinity), /count/);
  assert.equal(scheduleAt(eps, 1, 1, 999999).upcoming.length, MAX_SCHEDULE_COUNT - 1);
});

test('rotation sorts episodes and reaches every episode in a longer show', () => {
  const eps = [
    episode('totally-spies', 5), episode('daria', 2), episode('totally-spies', 1),
    episode('daria', 1), episode('totally-spies', 4), episode('totally-spies', 3),
    episode('totally-spies', 2),
  ];
  const rotation = buildRotation(eps, { enabledShows: ['totally-spies', 'daria'], episodesPerShow: 2 });
  assert.deepEqual(rotation.slice(0, 4).map(ep => ep.id), ['totally-spies-1', 'totally-spies-2', 'daria-1', 'daria-2']);
  assert.deepEqual(new Set(rotation.filter(ep => ep.showId === 'totally-spies').map(ep => ep.number)), new Set([1, 2, 3, 4, 5]));
  assert.deepEqual(rotation.slice(4, 6).map(ep => ep.id), ['totally-spies-3', 'totally-spies-4']);
  const seasons = [
    { ...episode('daria', 1), id: 's2e1', season: 2 },
    { ...episode('daria', 1), id: 's1e2', season: 1, episode: 2 },
    { ...episode('daria', 1), id: 's1e1', season: 1 },
  ];
  assert.deepEqual(buildRotation(seasons, { enabledShows: ['daria'], episodesPerShow: 1 }).map(ep => ep.id), ['s1e1', 's1e2', 's2e1']);
  assert.throws(() => buildRotation(eps, { enabledShows: ['unknown'], episodesPerShow: 2 }));
  assert.throws(() => buildRotation(eps, { enabledShows: ['daria'], episodesPerShow: 7 }));
});

async function temporaryChannel(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-channel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data'), { recursive: true });
  await writeFile(path.join(root, 'data', 'state.json'), JSON.stringify({ epoch: 1000 }));
  const library = { episodes: [episode('totally-spies', 1), episode('totally-spies', 2), episode('daria', 1)] };
  library.getEpisodes = () => library.episodes;
  const logger = { warn() {} };
  let currentTime = 5000;
  const manager = new ChannelManager({ root, library, logger, now: () => currentTime });
  await manager.init();
  return { root, library, manager, logger, setTime: value => { currentTime = value; } };
}

test('plan changes are pending until the current episode and bumper finish, then survive restart', async t => {
  const { root, manager, setTime } = await temporaryChannel(t);
  const before = await manager.getSchedule({ now: 5000 });
  assert.equal(before.current.id, 'totally-spies-1');

  const plan = await manager.updatePlan({ enabledShows: ['daria', 'totally-spies'], episodesPerShow: 1 });
  assert.equal(plan.pending.effectiveAt, before.current.end + 8000);
  assert.equal(plan.pending.revision, plan.revision + 1);

  const stillOld = await manager.getSchedule({ now: plan.pending.effectiveAt - 1 });
  assert.equal(stillOld.current.id, before.current.id);
  assert.ok(stillOld.upcoming.some(item => item.start === plan.pending.effectiveAt && item.showId === 'daria'));

  let restartedTime = 5000;
  const restarted = new ChannelManager({ root, library: { getEpisodes: () => [episode('totally-spies', 1), episode('totally-spies', 2), episode('daria', 1)] }, logger: { warn() {} }, now: () => restartedTime });
  await restarted.init();
  assert.equal((await restarted.getPlan()).pending.effectiveAt, plan.pending.effectiveAt);
  restartedTime = plan.pending.effectiveAt;
  setTime(restartedTime);
  const [atBoundary, activatedPlan] = await Promise.all([
    restarted.getSchedule({ now: restartedTime }),
    restarted.getPlan(),
  ]);
  assert.equal(atBoundary.current.start, plan.pending.effectiveAt);
  assert.equal(atBoundary.current.showId, 'daria');
  assert.equal(atBoundary.pending, null);
  assert.equal(activatedPlan.pending, null);
  assert.ok(activatedPlan.revision >= plan.pending.revision);
  assert.ok(atBoundary.revision >= plan.pending.revision);
});

test('plan rejects unknown and not ready shows without dropping their IDs silently', async t => {
  const { manager } = await temporaryChannel(t);
  await assert.rejects(manager.updatePlan({ enabledShows: ['unknown'], episodesPerShow: 2 }), { code: 'INVALID_PLAN', status: 400 });
  await assert.rejects(manager.updatePlan({ enabledShows: ['nana'], episodesPerShow: 2 }), { code: 'INVALID_PLAN', status: 400 });
  const plan = await manager.getPlan();
  assert.deepEqual(plan.enabledShows, ['totally-spies']);
  assert.equal(plan.availableReadyShowCounts.daria, 1);
});

test('saving an unchanged plan is a no-op and changing blocks continues each show',async t=>{
  const {manager,setTime}=await temporaryChannel(t);
  const before=await manager.getSchedule();const unchanged=await manager.updatePlan({enabledShows:['totally-spies'],episodesPerShow:2});
  assert.equal(unchanged.pending,null);assert.equal((await manager.getSchedule()).current.id,before.current.id);
  const changed=await manager.updatePlan({enabledShows:['totally-spies','daria'],episodesPerShow:1});
  const forecast=await manager.getSchedule();assert.equal(forecast.upcoming[0].id,'totally-spies-2','existing show resumes after the finished episode');
  setTime(changed.pending.effectiveAt);const next=await manager.getSchedule();assert.equal(next.current.id,'totally-spies-2');assert.equal(next.upcoming[0].showId,'daria');
});

test('empty ready library returns a 503-coded error without crashing init', async t => {
  const { manager, library } = await temporaryChannel(t);
  library.episodes = [];
  await assert.rejects(manager.getSchedule(), { code: 'EMPTY_LIBRARY', status: 503 });
});

test('revoked current episode keeps the channel epoch and advances revision with a warning', async t => {
  const { manager, library, logger } = await temporaryChannel(t);
  const warnings = [];
  logger.warn = message => warnings.push(message);
  const first = await manager.getSchedule({ now: 5000 });
  library.episodes = [episode('totally-spies', 2)];
  const fallback = await manager.getSchedule({ now: 5000 });
  assert.equal(first.current.id, 'totally-spies-1');
  assert.equal(fallback.current.id, 'totally-spies-2');
  assert.equal(fallback.current.start, 1000);
  assert.ok(fallback.revision > first.revision);
  assert.equal(warnings.length, 1);
});

test('daily plan survives restart and a future plan does not evict live playback',async t=>{
  const {root,manager,library,setTime}=await temporaryChannel(t);
  for(const ep of library.episodes)ep.showTitle=ep.showId;
  const queued=await manager.updatePlan({enabledShows:['totally-spies','daria'],episodesPerShow:2,mode:'dayparts'});
  setTime(queued.pending.effectiveAt+1000);
  const live=await manager.getSchedule({count:8});
  assert.equal(live.mode,'dayparts');assert.equal(live.timeZone,'Europe/Rome');
  await manager.updatePlan({enabledShows:['totally-spies','daria'],episodesPerShow:3,mode:'dayparts'});
  const still=await manager.getSchedule({count:8});assert.equal(still.current.id,live.current.id);
  await manager.close();
  const currentTime=queued.pending.effectiveAt+1000;
  const restored=new ChannelManager({root,library,now:()=>currentTime,logger:{warn(){}}});
  await restored.init();const result=await restored.getSchedule({count:8});
  assert.equal(result.current.id,live.current.id);
  assert.equal([...restored.dailyCaches.values()][0].checkpointRestored,true);
  await restored.close();
});

function expandedCatalogue() {
  return SHOWS.flatMap(({ id, title }) => Array.from({ length: id === 'happy-together' ? 343 : 1 }, (_, index) => ({
    ...episode(id, index + 1, 1200 + index),
    showTitle: title,
    season: id === 'gossip-girl' ? 2 : 1,
  })));
}

test('all 19 ready shows can be saved and scheduled together in dayparts', async t => {
  const { manager, library, setTime } = await temporaryChannel(t);
  library.episodes = expandedCatalogue();
  const enabledShows = SHOWS.map(show => show.id);
  assert.equal(enabledShows.length, 19);
  const queued = await manager.updatePlan({ enabledShows, episodesPerShow: 2, mode: 'dayparts' });
  assert.deepEqual(queued.pending.enabledShows, enabledShows);
  setTime(queued.pending.effectiveAt);
  const live = await manager.getSchedule({ count: MAX_SCHEDULE_COUNT });
  assert.equal(live.mode, 'dayparts');
  assert.deepEqual(new Set([live.current, ...live.upcoming].map(item => item.showId)), new Set(enabledShows));
  assert.deepEqual((await manager.getPlan()).enabledShows, enabledShows);
});

test('rotation seeks across a 6536-slot cycle with short shows and an odd-length long show', async t => {
  const { manager, library, setTime } = await temporaryChannel(t);
  library.episodes = expandedCatalogue();
  const enabledShows = ['happy-together', ...SHOWS.map(show => show.id).filter(id => id !== 'happy-together')];
  const queued = await manager.updatePlan({ enabledShows, episodesPerShow: 2, mode: 'rotation' });
  const { effectiveAt } = queued.pending;
  const byShow = enabledShows.map(id => library.episodes.filter(ep => ep.showId === id));
  const expected = [];
  for (let step = 0; step < 344; step += 2) {
    for (const episodes of byShow) expected.push(episodes[step % episodes.length], episodes[(step + 1) % episodes.length]);
  }
  assert.equal(expected.length, 6536);
  const elapsedAt = index => expected.slice(0, index).reduce((sum, ep) => sum + (ep.duration + BUMPER_SECONDS) * 1000, 0);
  for (const elapsed of [0, elapsedAt(6498), elapsedAt(6535) + expected.at(-1).duration * 1000, elapsedAt(6536)]) {
    const now = effectiveAt + elapsed;
    setTime(now);
    const result = await manager.getSchedule({ count: 3 });
    const reference = scheduleAt(expected, effectiveAt, now, 3);
    for (const key of ['phase', 'offset', 'current', 'upcoming', 'cycleHours']) assert.deepEqual(result[key], reference[key]);
  }
});

test('replays the old Rome grid beyond its saved buffer and changes grid after the on-air episode', async t => {
  const epoch = atRome('2026-03-26T01:00:00');
  const enabledShows = ['sailor-moon', 'hey-arnold', 'over-garden-wall', 'totally-spies'];
  const episodes = enabledShows.flatMap(id => Array.from({ length: 42 }, (_, index) => ({
    ...episode(id, index + 1, 1250 + index), showTitle: SHOWS.find(show => show.id === id).title,
  })));
  const added = { ...episodes[0], id: 'sailor-moon-r-1', season: 2 };
  const state = { epoch, mode: 'dayparts', timeZone: 'Europe/Rome', revision: 4, enabledShows, episodesPerShow: 2,
    startEpisodes: {}, pending: null };
  const old = new DaypartScheduler({ ...state, episodes, profile: TEN_SHOW_DAYPARTS });
  const snapshot = old.checkpoint(epoch + 3_600_000);
  delete snapshot.profile; // Existing master checkpoints omit the profile.
  const wake = old.at(atRome('2026-03-30T03:16:00', '+02:00')).current;
  const now = wake.start + 60_000;
  assert.ok(now > snapshot.items.at(-1).end);
  assert.ok(now < wake.end);
  const oldAirings = old.airingsThrough(now);
  const gap = oldAirings.filter(item => item.start > snapshot.items.at(-1).end);
  assert.ok(gap.length >= 2);
  const { root, manager, make, setTime } = await channelAt({ t, now, episodes: [...episodes, added],
    stateFile: { ...state, daypartCheckpoint: snapshot } });
  const live = await manager.getSchedule({ count: 64 });
  assert.equal(live.phase, 'episode');
  assert.equal(live.offset, 60);
  assert.deepEqual(live.current, wake);
  const previous = gap.at(-2);
  assert.deepEqual((await manager.getSchedule({ now: previous.start, count: 1 })).current, previous);
  const boundary = nextDaypartSlot(wake.end, state.timeZone);
  assert.equal(live.upcoming[0].start, boundary);
  assert.ok(live.upcoming.some(item => item.blockId === 'weekday-night-guest'));
  const migrated = JSON.parse(await readFile(path.join(root, 'data', 'channel.json'), 'utf8')).daypartCheckpoint;
  assert.equal(migrated.resumeAt, wake.end);
  assert.notEqual(migrated.fingerprint, snapshot.fingerprint);
  assert.deepEqual(migrated.items[0], wake);
  await manager.close();

  const restarted = await make().init();
  assert.deepEqual(await restarted.getSchedule({ count: 64 }), live);
  setTime(boundary);
  assert.deepEqual((await restarted.getSchedule()).current, live.upcoming[0]);
  await restarted.close();
});

test('a full v3 checkpoint uses its original show windows through wake-up', async t => {
  const epoch = atRome('2026-03-26T01:00:00');
  const episodes = Array.from({ length: 40 }, (_, index) => ({ ...episode('gossip-girl', index + 1, 1250),
    season: 2, showTitle: 'Сплетница' }));
  const state = { epoch, mode: 'dayparts', timeZone: 'Europe/Rome', revision: 4, enabledShows: ['gossip-girl'],
    episodesPerShow: 2, startEpisodes: {}, pending: null };
  const old = new DaypartScheduler({ ...state, episodes, profile: TEN_SHOW_DAYPARTS, enforceShowWindows: false });
  const checkpoint = old.checkpoint(epoch);
  delete checkpoint.profile;
  delete checkpoint.state;
  const now = atRome('2026-03-30T14:01:00', '+02:00');
  assert.ok(now > checkpoint.items.at(-1).end);
  const { manager } = await channelAt({ t, now, episodes, stateFile: { ...state, daypartCheckpoint: checkpoint } });
  const live = await manager.getSchedule();
  assert.equal(live.phase, 'episode');
  assert.deepEqual(live.current, old.at(now).current);
  assert.equal(live.upcoming[0].start, atRome('2026-03-30T21:00:00', '+02:00'));
  await manager.close();
});

test('migrates the old checkpoint once and keeps past and live airings through replanning and restart', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-grid-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data'));
  const file = path.join(root, 'data', 'channel.json');
  const episodes = Array.from({ length: 40 }, (_, index) => ({
    ...episode('totally-spies', index + 1, 1300.75), showTitle: 'Тотали Спайс!',
  }));
  const epoch = Date.parse('2026-11-30T06:02:09+01:00');
  const state = {
    epoch, mode: 'dayparts', timeZone: 'Europe/Rome', enabledShows: ['totally-spies'],
    revision: 4, episodesPerShow: 2, startEpisodes: { 'totally-spies': 'totally-spies-8' }, pending: null,
  };
  const old = legacyDaypartHistory({ ...state, episodes, now: epoch + 4 * 3_600_000 });
  let now = old[1].start + 1000;
  await writeFile(file, JSON.stringify({
    ...state, daypartCheckpoint: { schema: 1, at: epoch, items: old, fingerprint: 'older catalogue' },
  }));
  const options = { root, library: { getEpisodes: () => episodes }, now: () => now, logger: { warn() {} } };
  const manager = await new ChannelManager(options).init();
  const migrated = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(migrated.daypartCheckpoint.schema, DAYPART_SCHEDULE_VERSION);
  assert.deepEqual(migrated.daypartCheckpoint.history, [old[0]]);
  const live = await manager.getSchedule();
  assert.deepEqual(live.current, old[1]);
  assert.notEqual(live.upcoming[0].start, old[2].start);
  assert.equal(live.upcoming[0].start % 300_000, 0);
  assert.equal(live.upcoming[0].episode, old[1].episode + 1);
  await manager.close();

  const restarted = await new ChannelManager(options).init();
  assert.equal((await restarted.getPlan()).revision, migrated.revision);
  assert.deepEqual((await restarted.getSchedule()).upcoming, live.upcoming);
  assert.deepEqual((await restarted.getSchedule({ now: old[0].start })).current, old[0]);
  now = old[1].end + 8_000;
  const queued = await restarted.updatePlan({ enabledShows: state.enabledShows, episodesPerShow: 3 });
  assert.ok(queued.pending.effectiveAt > now);
  assert.deepEqual((await restarted.getSchedule()).current, old[1]);
  now = queued.pending.effectiveAt;
  const active = await restarted.getSchedule();
  assert.equal(active.phase, 'episode');
  assert.equal(active.current.episode, old[1].episode + 1);
  assert.equal(active.current.start, now);
  assert.deepEqual((await restarted.getSchedule({ now: old[1].start })).current, old[1]);
  assert.deepEqual((await restarted.getSchedule({ now: old[0].start })).current, old[0]);
  await restarted.close();
});

test('migrates a v2 daypart checkpoint by retaining aired items and rebuilding its future', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-grid-v2-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data'));
  const file = path.join(root, 'data', 'channel.json');
  const episodes = Array.from({ length: 40 }, (_, index) => ({
    ...episode('totally-spies', index + 1, 1300.75), showTitle: 'Totally Spies!',
  }));
  const epoch = Date.parse('2026-11-30T06:02:09+01:00');
  const now = epoch + 45 * 60_000;
  const state = {
    epoch, mode: 'dayparts', timeZone: 'Europe/Rome', enabledShows: ['totally-spies'],
    revision: 4, episodesPerShow: 2, startEpisodes: { 'totally-spies': 'totally-spies-8' }, pending: null,
  };
  const oldScheduler = new DaypartScheduler({ ...state, episodes, scheduleVersion: 2 });
  const old = oldScheduler.at(now, 4);
  const legacyFuture = old.upcoming[0];
  const checkpoint = oldScheduler.checkpoint(now);
  assert.equal(checkpoint.schema, 2);
  await writeFile(file, JSON.stringify({ ...state, daypartCheckpoint: checkpoint }));

  const manager = await new ChannelManager({
    root, library: { getEpisodes: () => episodes }, now: () => now, logger: { warn() {} },
  }).init();
  t.after(() => manager.close());
  const migrated = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(migrated.daypartCheckpoint.schema, DAYPART_SCHEDULE_VERSION);
  assert.deepEqual(migrated.daypartCheckpoint.history, checkpoint.history);
  const current = await manager.getSchedule({ now, count: 4 });
  assert.deepEqual(current.current, old.current);
  assert.notDeepEqual(current.upcoming[0], legacyFuture);
  assert.equal(current.upcoming[0].start % 300_000, 0);
  assert.ok(current.upcoming[0].start - current.current.end <= 5 * 60_000);
});

test('a seven-day preview covers dense short-clip schedules without mutating live playback or activating pending plans', async t => {
  const weekMs = 168 * 60 * 60 * 1000;
  const epoch = Date.parse('2026-03-28T23:30:00Z');
  for (const mode of ['rotation', 'dayparts']) {
    const root = await mkdtemp(path.join(os.tmpdir(), `neon-week-${mode}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'channel.json'), JSON.stringify({
      revision: 1,
      mode,
      timeZone: 'Europe/Rome',
      epoch,
      enabledShows: ['totally-spies'],
      episodesPerShow: 2,
      startEpisodes: {},
      pending: null,
    }));

    const library = {
      getEpisodes: () => [
        episode('totally-spies', 1), episode('totally-spies', 2),
        episode('daria', 1), episode('daria', 2),
      ],
    };
    let now = epoch + 5_000;
    const manager = new ChannelManager({ root, library, logger: { warn() {} }, now: () => now });
    await manager.init();
    t.after(() => manager.close());

    const liveBefore = await manager.getSchedule({ now, count: 1 });
    const changed = await manager.updatePlan({ enabledShows: ['totally-spies', 'daria'], episodesPerShow: 1, mode });
    const pendingBoundary = changed.pending.effectiveAt;
    assert.ok(pendingBoundary > now);

    const preview = await manager.getSchedule({ now, count: MAX_SCHEDULE_COUNT, hours: 168 });
    const items = [preview.current, ...preview.upcoming];
    assert.ok(items.at(-1).start < now + weekMs);
    if (mode === 'rotation') {
      assert.ok(items.length > MAX_SCHEDULE_COUNT, 'rotation preview must continue past count=1024');
      assert.ok(items.at(-1).end + 8_000 >= now + weekMs, 'rotation preview covers the 168-hour tail');
    } else {
      const afterRange = await manager.getSchedule({ now: now + weekMs, count: 2 });
      assert.deepEqual(afterRange.current, items.at(-1), 'preview covers all daypart starts before its cutoff');
      assert.ok(preview.upcoming.every(item => item.start % 300_000 === 0));
    }
    assert.equal(new Set(items.map(item => item.start)).size, items.length, 'schedule starts must be unique');
    for (let index = 1; index < items.length; index++) {
      assert.ok(items[index].start >= items[index - 1].end + 8_000);
    }

    const liveAfter = await manager.getSchedule({ now, count: 1 });
    const planAfter = await manager.getPlan();
    assert.deepEqual(liveAfter.current, liveBefore.current, 'preview must not shift the live current episode');
    assert.equal(planAfter.pending.effectiveAt, pendingBoundary, 'preview must not activate a future pending plan');
    assert.equal(planAfter.mode, mode);
    now = pendingBoundary - 1;
    const justBeforeBoundary = await manager.getSchedule({ now, count: 1 });
    assert.equal(justBeforeBoundary.current.id, liveBefore.current.id);
    assert.equal((await manager.getPlan()).pending.effectiveAt, pendingBoundary);
  }
});

const atRome = (dateTime, offset = '+01:00') => Date.parse(`${dateTime}${offset}`);

async function channelAt({ t, epoch, now, episodes: initial, state = {}, stateFile }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'neon-p1-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'data'), { recursive: true });
  if (stateFile) await writeFile(path.join(root, 'data', 'channel.json'), JSON.stringify(stateFile));
  else await writeFile(path.join(root, 'data', 'state.json'), JSON.stringify({ epoch }));
  const library = { episodes: initial, getEpisodes() { return this.episodes; } };
  let current = now;
  const make = () => new ChannelManager({ root, library, logger: { warn() {} }, now: () => current });
  const manager = make();
  await manager.init();
  return { root, library, manager, make, setTime: value => { current = value; } };
}

test('a valid new plan is applied at once when the live rotation has no ready episodes', async t => {
  const epoch = atRome('2026-12-07T12:00:00');
  const { manager, library } = await channelAt({ t, epoch, now: epoch + 5000,
    episodes: [episode('totally-spies', 1), episode('daria', 1)] });
  library.episodes = [episode('daria', 1)];
  const plan = await manager.updatePlan({ enabledShows: ['daria'], episodesPerShow: 2 });
  assert.equal(plan.pending, null);
  assert.deepEqual(plan.enabledShows, ['daria']);
  const live = await manager.getSchedule({ now: epoch + 5000 });
  assert.equal(live.current.id, 'daria-1');
  assert.equal(live.current.start, epoch + 5000);
});

test('switching from rotation to the daily grid never cuts an airing and all views share one boundary', async t => {
  const epoch = atRome('2026-12-07T12:00:00');
  const eps = [episode('totally-spies', 1, 54), episode('totally-spies', 2, 1800), episode('daria', 1, 600)];
  for (const ep of eps) ep.showTitle = ep.showId;
  const { manager, setTime } = await channelAt({ t, epoch, now: epoch + 56_000, episodes: eps });
  const plan = await manager.updatePlan({ enabledShows: ['totally-spies', 'daria'], episodesPerShow: 2, mode: 'dayparts' });
  const boundary = plan.pending.effectiveAt;
  assert.equal(boundary, atRome('2026-12-07T12:05:00'));

  for (const now of [epoch + 100_000, boundary - 1]) {
    setTime(now);
    const player = await manager.getSchedule({ now, count: 1 });
    const guide = await manager.getSchedule({ now, count: 1024, hours: 2 });
    assert.equal(player.current.id, 'totally-spies-1', 'the unfinished episode must not start');
    assert.equal(player.phase, 'bumper');
    assert.equal(guide.current.id, player.current.id);
    assert.equal(guide.upcoming[0].start, boundary);
    assert.ok(guide.upcoming.every(item => item.id !== 'totally-spies-2' || item.start >= boundary));
    assert.ok([guide.current, ...guide.upcoming].every(item => item.start >= boundary || item.end <= boundary));
  }
  setTime(boundary);
  const atBoundary = await manager.getSchedule({ now: boundary, count: 20 });
  assert.equal(atBoundary.current.start, boundary);
  assert.equal(atBoundary.mode, 'dayparts');
  assert.equal(atBoundary.pending, null);
  const resumed = [atBoundary.current, ...atBoundary.upcoming].find(item => item.showId === 'totally-spies');
  assert.equal(resumed.id, 'totally-spies-2', 'the cut show continues with the episode that never aired');
});

test('a failed write keeps the old plan in memory and reports a storage error', async t => {
  const epoch = atRome('2026-12-07T12:00:00');
  const { root, manager } = await channelAt({ t, epoch, now: epoch + 5000,
    episodes: [episode('totally-spies', 1), episode('totally-spies', 2), episode('daria', 1)] });
  const before = await manager.getPlan();
  const realFile = manager.file;
  manager.file = path.join(root, 'missing-dir', 'channel.json');
  await assert.rejects(manager.updatePlan({ enabledShows: ['daria'], episodesPerShow: 1 }),
    error => error.code === 'STORAGE_ERROR' && error.code !== 'INVALID_PLAN');
  const after = await manager.getPlan();
  assert.equal(after.pending, null);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.enabledShows, before.enabledShows);
  manager.file = realFile;
  const saved = await manager.updatePlan({ enabledShows: ['daria'], episodesPerShow: 1 });
  assert.ok(saved.pending);
  assert.equal(JSON.parse(await readFile(realFile, 'utf8')).pending.enabledShows[0], 'daria');
});

test('old unbounded channel.json migrates to a compact checkpoint without moving the air', async t => {
  const epoch = atRome('2026-11-01T00:00:00');
  const now = atRome('2026-11-21T07:37:00');
  const eps = ['totally-spies', 'daria', 'hey-arnold', 'happy-together'].flatMap(showId =>
    Array.from({ length: 25 }, (_, i) => ({ ...episode(showId, i + 1, 600 + (i % 4) * 60), showTitle: showId })));
  const enabledShows = ['totally-spies', 'daria', 'hey-arnold', 'happy-together'];
  const reference = new DaypartScheduler({ episodes: eps, epoch });
  reference.at(now, 1024);
  const index = reference.items.findLast(item => item.start <= now) && reference.items.indexOf(reference.items.findLast(item => item.start <= now));
  const oldFormat = {
    revision: 7, mode: 'dayparts', timeZone: 'Europe/Rome', epoch, enabledShows, episodesPerShow: 2,
    startEpisodes: {}, pending: null,
    daypartCheckpoint: {
      schema: DAYPART_SCHEDULE_VERSION, fingerprint: reference.fingerprint, at: now, resumeAt: epoch,
      history: reference.items.slice(0, index), items: reference.items.slice(index, index + 1024),
    },
  };
  assert.ok(oldFormat.daypartCheckpoint.history.length > 1000);
  const expected = reference.at(now, 200);
  const { root, manager, make, setTime } = await channelAt({ t, now, episodes: eps, stateFile: oldFormat });
  const migrated = await manager.getSchedule({ now, count: 200 });
  assert.equal(migrated.current.id, expected.current.id);
  assert.equal(migrated.current.start, expected.current.start);
  assert.deepEqual(migrated.upcoming, expected.upcoming, 'each show keeps its next episode');
  await manager.close();
  const file = path.join(root, 'data', 'channel.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(saved.daypartCheckpoint.history.length <= 48);
  assert.ok(saved.daypartCheckpoint.items.length <= 64);
  assert.ok((await readFile(file)).length < 80_000, 'checkpoint size is bounded');

  setTime(now + 90_000);
  const restarted = make();
  await restarted.init();
  const again = await restarted.getSchedule({ now: now + 90_000, count: 50 });
  assert.equal(again.current.id, expected.current.id);
  assert.equal([...restarted.dailyCaches.values()][0].checkpointRestored, true);
});

test('an old checkpoint with a barred daytime Gossip Girl airing is rebuilt and keeps the on-air episode', async t => {
  const epoch = atRome('2026-12-07T08:00:00');
  const now = atRome('2026-12-07T09:07:00');
  const eps = ['totally-spies', 'gossip-girl', 'daria'].flatMap(showId =>
    Array.from({ length: 20 }, (_, i) => ({ ...episode(showId, i + 1, 600), season: 2, showTitle: showId })));
  const reference = new DaypartScheduler({ episodes: eps, epoch });
  reference.at(now, 200);
  const items = reference.items.map(item => ({ ...item }));
  const index = items.indexOf(items.findLast(item => item.start <= now));
  const gossip = eps.find(ep => ep.showId === 'gossip-girl');
  const slot = items[index + 3];
  items[index + 3] = { ...slot, id: gossip.id, number: gossip.number, title: gossip.title, showId: 'gossip-girl',
    showTitle: 'gossip-girl', season: 2, episode: gossip.episode, duration: 600, end: slot.start + 600_000 };
  const stateFile = {
    revision: 3, mode: 'dayparts', timeZone: 'Europe/Rome', epoch, enabledShows: ['totally-spies', 'gossip-girl', 'daria'],
    episodesPerShow: 2, startEpisodes: {}, pending: null,
    daypartCheckpoint: { schema: DAYPART_SCHEDULE_VERSION, fingerprint: reference.fingerprint, at: now, resumeAt: epoch,
      history: items.slice(0, index), items: items.slice(index) },
  };
  const { manager } = await channelAt({ t, now, episodes: eps, stateFile });
  const result = await manager.getSchedule({ now, count: 100 });
  assert.equal(result.current.id, items[index].id);
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: '2-digit', hourCycle: 'h23' });
  for (const item of result.upcoming.filter(entry => entry.showId === 'gossip-girl')) {
    assert.ok(Number(hour.format(item.start)) >= 21);
  }
});
