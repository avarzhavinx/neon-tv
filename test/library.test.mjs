import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, readFile, rename, stat, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryManager, parseEpisode, safeEpisodeId } from '../lib/library.mjs';
import { resetReleaseOverrides, setReleaseOverrides } from '../lib/release-overrides.mjs';

const goodProbe = async () => ({ format: { duration: '1234.5' }, streams: [
  { index: 0, codec_type: 'video', width: 720, height: 480 },
  { index: 1, codec_type: 'audio', tags: { language: 'jpn', title: 'Japanese' } },
] });

async function fixture({ stabilityMs = 0, probe = goodProbe, excludedSeasons = {} } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-library-'));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true }); await mkdir(libraryRoot, { recursive: true });
  const manager = new LibraryManager({ root, libraryRoot, ffprobe: 'unused', stabilityMs, probe, excludedSeasons, logger: { info() {}, error() {} } });
  await manager.init();
  return { tmp, root, libraryRoot, manager };
}

async function media(fx, relative) {
  const file = path.join(fx.libraryRoot, relative); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'fixture-video-content'); return file;
}

async function runScan(manager) { const result = manager.scan(); await manager.activeScan; assert.equal(result.status, 'running'); return manager.publicSummary(); }

test('episode parser handles seasons, common naming styles, and safe deterministic IDs', () => {
  assert.deepEqual(parseEpisode('S01E07 - The Room.m4v'), { season: 1, episode: 7, title: 'The Room' });
  assert.deepEqual(parseEpisode('Example Series.2x11.The.Magnificent.Murkoff.mp4'), { season: 2, episode: 11, title: 'Example Series The Magnificent Murkoff' });
  assert.equal(parseEpisode('not-an-episode.mp4'), null);
  assert.deepEqual(parseEpisode('001. Знакомство с соседями.mp4', 'Счастливы вместе 1-6 Сезоны/1 Сезон'), { season: 1, episode: 1, title: 'Знакомство с соседями' });
  assert.deepEqual(parseEpisode('Example Series - 01 DVDRip.mp4', 'Example Series'), { season: 1, episode: 1, title: 'Example Series' });
  assert.deepEqual(parseEpisode('Series - 001. Example Episode.m4v'), { season: 1, episode: 1, title: 'Series Example Episode' });
  assert.deepEqual(parseEpisode('237-238-239. Букины, не разводитесь!.mp4', 'Счастливы вместе/6 Сезон'), { season: 6, episode: 237, title: 'Букины, не разводитесь!' });
  assert.equal(parseEpisode('Series 2001 1080p.mp4'), null, 'release years and resolution labels are not episode numbers');
  assert.equal(parseEpisode('Series - 1080p.mp4'), null, 'a resolution label is not an episode number');
  const id = safeEpisodeId('nana', `${'x'.repeat(140)}.mp4`);
  assert.ok(/^[a-z0-9-]+$/.test(id)); assert.ok(id.length <= 80); assert.equal(id, safeEpisodeId('nana', `${'x'.repeat(140)}.mp4`));
});

test('new unchanged media stays pending until explicitly approved', async () => {
  const fx = await fixture(); await media(fx, path.join('NANA', 'Season 1', 'S01E01 - Episode.m4v'));
  await runScan(fx.manager); await runScan(fx.manager);
  assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 1);
  assert.equal(fx.manager.getEpisodes().length, 0);
  await assert.rejects(fx.manager.approve('nana', {}), /acknowledgeComplete/);
  await fx.manager.approve('nana', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
});

test('meaningful embedded episode titles replace filenames but show-only metadata is ignored', async t => {
  const fx = await fixture({ probe: async () => ({ ...await goodProbe(), format: { duration: '1234.5', tags: { title: 'S01E07 - The Room' } } }) });
  await media(fx, path.join('NANA', 'Season 1', 'S01E07 - filename title.m4v'));
  await runScan(fx.manager); await runScan(fx.manager);
  assert.equal(fx.manager.getEpisodes({ readyOnly: false })[0].title, 'The Room');
  await fx.manager.close();
  await rm(fx.tmp, { recursive: true, force: true });

  const showOnly = await fixture({ probe: async () => ({ ...await goodProbe(), format: { duration: '1234.5', tags: { title: 'NANA' } } }) });
  t.after(async () => { await showOnly.manager.close(); await rm(showOnly.tmp, { recursive: true, force: true }); });
  await media(showOnly, path.join('NANA', 'Season 1', 'S01E07 - filename title.m4v'));
  await runScan(showOnly.manager); await runScan(showOnly.manager);
  assert.equal(showOnly.manager.getEpisodes({ readyOnly: false })[0].title, 'filename title');
});

test('one-time embedded-title migration preserves an existing episode approval', async t => {
  let probes = 0;
  const fx = await fixture({ stabilityMs: 0, probe: async () => {
    probes++;
    return { ...await goodProbe(), format: { duration: '1234.5', tags: { title: 'The Room' } } };
  } });
  t.after(async () => { await fx.manager.close(); await rm(fx.tmp, { recursive: true, force: true }); });
  await media(fx, path.join('NANA', 'Season 1', 'S01E07 - filename title.m4v'));
  await runScan(fx.manager); await runScan(fx.manager);
  await fx.manager.approve('nana', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
  const old = fx.manager.state.episodes[0];
  delete old.titleInspected; delete old.embeddedTitle;
  old.title = 'filename title';
  await runScan(fx.manager);
  assert.equal(probes, 2, 'the safe rescan inspects old media once');
  assert.equal(fx.manager.getEpisode(old.id).embeddedTitle, 'The Room');
  assert.equal(fx.manager.getEpisodes().length, 1, 'title migration does not revoke the existing approval');
});

test('changed approved media is revoked and must stabilize again', async () => {
  const fx = await fixture({ stabilityMs: 0 }); const file = await media(fx, path.join('Happy Together', 'S01E01 Pilot.mp4'));
  await runScan(fx.manager); await runScan(fx.manager); await fx.manager.approve('happy-together', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
  await writeFile(file, 'new-content-with-a-different-size'); await utimes(file, new Date(), new Date());
  await runScan(fx.manager);
  assert.equal(fx.manager.getEpisodes().length, 0);
  await runScan(fx.manager);
  assert.equal(fx.manager.getEpisodes().length, 0, 'file changes never restore approval automatically');
  await fx.manager.approve('happy-together', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
});

test('malformed legacy input does not replace already persisted catalogue', async () => {
  const fx = await fixture();
  await writeFile(path.join(fx.root, 'data', 'library.json'), '{ broken');
  const saved = { version: 1, revision: 8, episodes: [{ id: 'keep-me', showId: 'nana', title: 'Keep', ready: false, metadataValid: true, size: 2, mtime: 1, audio: [] }], observations: {}, approvals: {}, errors: {}, scan: { status: 'complete' }, importedLegacy: true };
  await writeFile(path.join(fx.root, 'data', 'catalogue.json'), JSON.stringify(saved));
  const restored = new LibraryManager({ root: fx.root, libraryRoot: fx.libraryRoot, logger: { info() {}, error() {} } }); await restored.init();
  assert.equal(restored.getEpisode('keep-me').title, 'Keep');
  assert.ok(JSON.parse(await readFile(path.join(fx.root, 'data', 'catalogue.json'), 'utf8')).revision >= 8, 'source validation may advance revision but cannot replace the catalogue');
});

test('season caps and excluded Daria movies, Nana recaps, and non-creditless main episodes are enforced', async () => {
  const fx = await fixture();
  await media(fx, path.join('Gossip Girl', 'Season 4', 'S04E01.mp4'));
  await media(fx, path.join('Sailor Moon', 'Season 4', 'S04E01.mp4'));
  await media(fx, path.join('Daria', 'Movies', 'S01E01 Is It Fall Yet.mp4'));
  await media(fx, path.join('NANA', 'Recaps', 'S01E05 Recap.mp4'));
  await media(fx, path.join('NANA', 'Season 1', 'S01E01 - Episode.m4v'));
  await runScan(fx.manager);
  const episodes = fx.manager.getEpisodes({ readyOnly: false });
  assert.equal(episodes.length, 1); assert.equal(episodes[0].showId, 'nana');
});

test('excluded seasons are not probed, ready, or approved and need fresh approval when re-enabled', async () => {
  let probes = 0;
  const fx = await fixture({ probe: async file => { probes++; return goodProbe(file); } });
  await media(fx, path.join('Gossip Girl', 'Season 1', 'S01E01.mp4'));
  await media(fx, path.join('Gossip Girl', 'Season 1', 'S01E02.mp4'));
  await media(fx, path.join('Gossip Girl', 'Season 2', 'S02E01.mp4'));
  await runScan(fx.manager); await runScan(fx.manager); await fx.manager.approve('gossip-girl', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 3, 'fixture starts with both seasons approved');
  await fx.manager.close();

  probes = 0;
  const excluded = new LibraryManager({ root: fx.root, libraryRoot: fx.libraryRoot, stabilityMs: 0, probe: async file => { probes++; return goodProbe(file); }, excludedSeasons: { 'gossip-girl': [1] }, logger: { info() {}, error() {} } });
  await excluded.init();
  assert.equal(excluded.getEpisodes().length, 1, 'init immediately makes the previously approved excluded season unavailable');
  assert.equal(excluded.getEpisodes({ readyOnly: false }).length, 3, 'existing metadata remains indexed for review');
  assert.equal(excluded.publicSummary().shows.find(s => s.id === 'gossip-girl').excludedCount, 2);
  await runScan(excluded); await runScan(excluded);
  assert.equal(probes, 0, 'excluded season is filtered before probing');
  assert.equal(excluded.publicSummary().shows.find(s => s.id === 'gossip-girl').discoveredCount, 1);
  const approval = await excluded.approve('gossip-girl', { acknowledgeComplete: true });
  assert.equal(approval.approvedCount, 1, 'approval covers season 2 only');
  await excluded.close();

  const restored = new LibraryManager({ root: fx.root, libraryRoot: fx.libraryRoot, stabilityMs: 0, probe: goodProbe, logger: { info() {}, error() {} } });
  await restored.init();
  assert.equal(restored.getEpisodes().length, 1, 'removing the exclusion does not restore the deleted approval');
  await runScan(restored); await runScan(restored);
  assert.equal(restored.getEpisodes().length, 1, 'the newly enabled season remains unready until an explicit approval');
  await restored.approve('gossip-girl', { acknowledgeComplete: true });
  assert.equal(restored.getEpisodes().length, 3);
  await restored.close();
});

test('configured sample audio sidecar attaches by matching basename and episode', async t => {
  setReleaseOverrides({ seriesAudioSidecars: { nana: {
    label: 'Russian Audio', extension: '.mka', preferredTitle: 'Russian Audio',
  } } });
  t.after(() => resetReleaseOverrides());
  const fx = await fixture();
  await media(fx, path.join('NANA', 'Season 1', 'S01E03 - Episode.m4v'));
  await media(fx, path.join('NANA', 'Russian Audio', 'S01E03 - Episode.mka'));
  await runScan(fx.manager);
  const episode = fx.manager.getEpisodes({ readyOnly: false })[0];
  assert.equal(episode.audioTracks, 2);
  assert.equal(episode.audio[0].index, 0); assert.match(episode.audio[0].externalFile, /Russian Audio/);
  assert.equal(episode.audio[0].title, 'Russian Audio');
  assert.equal(episode.audio[1].index, 0, 'Japanese keeps its original relative audio index after external tracks are inserted'); assert.equal(episode.audio[1].language, 'jpn'); assert.equal(episode.audio[1].streamIndex, 1);
  assert.ok(Number.isFinite(episode.audio[0].size)); assert.ok(Number.isFinite(episode.audio[0].mtime));
});

test('series sidecars match the release and select English from a folder, suffix or an explicit tag', async t => {
  const fx = await fixture({ probe: async file => /\.(?:mka|ac3)$/i.test(file)
    ? { format: { duration: /S01E03/.test(file) ? '900' : '1234.5' }, streams: [
      { index: 0, codec_type: 'audio', ...(file.endsWith('S01E04.mka') ? { tags: { language: 'eng' } } : {}) },
    ] }
    : { format: { duration: '1234.5' }, streams: [
      { index: 0, codec_type: 'video', width: 720, height: 480 },
      { index: 1, codec_type: 'audio', tags: { language: 'rus' } },
    ] } });
  t.after(async () => { await fx.manager.close(); await rm(fx.tmp, { recursive: true, force: true }); });
  const twin = path.join('Twin Peaks', 'Season 1');
  const wanted = await media(fx, path.join('Twin Peaks', 'ENG', 'S01E01.mka'));
  const suffixed = await media(fx, path.join(twin, 'S01E02.english.ac3'));
  const tagged = await media(fx, path.join(twin, 'S01E04.mka'));
  await media(fx, path.join(twin, 'S01E01.mp4'));
  await media(fx, path.join(twin, 'S01E02.mp4'));
  await media(fx, path.join(twin, 'S01E03.mp4'));
  await media(fx, path.join(twin, 'S01E04.mp4'));
  await media(fx, path.join(twin, 'S01E03.eng.ac3')); // wrong duration
  await media(fx, path.join('Other Release', 'ENG', 'S01E03.mka'));
  await runScan(fx.manager);
  const rows = fx.manager.getEpisodes({ readyOnly: false }).sort((a, b) => a.episode - b.episode);
  assert.deepEqual(rows.map(row => row.audio[0].externalFile), [wanted, suffixed, undefined, tagged]);
  assert.deepEqual(rows.map(row => row.audioFallback), [null, null, 'rus', null]);
});

test('preferring Russian audio preserves its original stream mapping', async()=>{
  const fx=await fixture({probe:async()=>({format:{duration:'120'},streams:[{index:0,codec_type:'video',width:640,height:480},{index:1,codec_type:'audio',tags:{language:'eng'}},{index:2,codec_type:'audio',tags:{language:'rus'}}]})});
  await media(fx,path.join('Счастливы вместе 1-6 Сезоны','1 Сезон','001. Знакомство с соседями.mp4'));
  await runScan(fx.manager);const ep=fx.manager.getEpisodes({readyOnly:false})[0];
  assert.equal(ep.showId,'happy-together');assert.equal(ep.audio[0].language,'rus');assert.equal(ep.audio[0].index,1);assert.equal(ep.audio[0].streamIndex,2);assert.equal(ep.audio[1].index,0);
});

test('legacy series keeps numbered IDs, inspects titles once, and revokes readiness after source change', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'neon-legacy-'));
  const root = path.join(tmp, 'app'); const libraryRoot = path.join(tmp, 'media');
  await mkdir(path.join(root, 'data'), { recursive: true });
  const file = path.join(libraryRoot, 'Totally Spies', '001. Example Episode.m4v');
  await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'legacy-video');
  const info = await stat(file);
  const legacy = [{ id: '001', number: 1, title: 'Legacy exact title', file, duration: 123, audioTracks: 2, size: info.size, mtime: info.mtimeMs }];
  await writeFile(path.join(root, 'data', 'library.json'), JSON.stringify(legacy));
  let probes = 0;
  const manager = new LibraryManager({ root, libraryRoot, stabilityMs: 0, probe: async () => { probes++; return goodProbe(); }, logger: { info() {}, error() {} } });
  await manager.init(); assert.equal(manager.getEpisodes().length, 1, 'init validates the saved source before restoring the live channel');
  await runScan(manager);
  assert.equal(manager.getEpisode('001').id, '001'); assert.equal(probes, 1, 'inspects cached legacy media once to discover embedded episode titles');
  assert.equal(manager.getEpisode('001').titleInspected, true);
  assert.equal(manager.getEpisodes().length, 1); assert.equal(manager.getEpisode('001').title, 'Legacy exact title');
  await writeFile(file, 'legacy-video-mutated'); await utimes(file, new Date(), new Date());
  await runScan(manager);
  assert.ok(manager.getEpisode('001')); assert.equal(manager.getEpisodes().length, 0, 'changed legacy source is no longer implicitly trusted');
});

test('missing library root retains the index but makes every episode unavailable', async () => {
  const fx = await fixture({ stabilityMs: 0 });
  await media(fx, path.join('NANA', 'S01E01 Nana.m4v'));
  await runScan(fx.manager); await runScan(fx.manager); await fx.manager.approve('nana', { acknowledgeComplete: true });
  assert.equal(fx.manager.getEpisodes().length, 1);
  const moved = `${fx.libraryRoot}.disconnected`; await rename(fx.libraryRoot, moved);
  await runScan(fx.manager);
  assert.equal(fx.manager.publicSummary().scan.status, 'unavailable');
  assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 1); assert.equal(fx.manager.getEpisodes().length, 0);
  await rename(moved, fx.libraryRoot); await runScan(fx.manager);
  assert.equal(fx.manager.getEpisodes().length, 1);
});

test('approval rechecks configured audio sidecar stat after the last scan', async t => {
  setReleaseOverrides({ seriesAudioSidecars: { nana: {
    label: 'Russian Audio', extension: '.mka', preferredTitle: 'Russian Audio',
  } } });
  t.after(() => resetReleaseOverrides());
  const fx = await fixture({ stabilityMs: 0 });
  await media(fx, path.join('NANA', 'Season 1', 'S01E03 - Episode.m4v'));
  const external = await media(fx, path.join('NANA', 'Russian Audio', 'S01E03 - Episode.mka'));
  await runScan(fx.manager); await runScan(fx.manager);
  await writeFile(external, 'changed external audio'); await utimes(external, new Date(), new Date());
  await assert.rejects(fx.manager.approve('nana', { acknowledgeComplete: true }), /External audio changed since last scan/);
  assert.equal(fx.manager.getEpisodes().length, 0);
});

test('close cancels an active scan without committing partial results', async () => {
  let unblock;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const fx = await fixture({ probe: async () => { await blocked; return goodProbe(); } });
  await media(fx, path.join('NANA', 'S01E01 Nana.m4v'));
  const before = fx.manager.publicSummary().revision;
  fx.manager.scan();
  await new Promise(resolve => setTimeout(resolve, 10));
  const closing = fx.manager.close(); unblock(); await closing;
  assert.equal(fx.manager.publicSummary().scan.status, 'cancelled');
  assert.equal(fx.manager.getEpisodes({ readyOnly: false }).length, 0);
  assert.ok(fx.manager.publicSummary().revision > before);
  assert.equal(fx.manager.scan().status, 'cancelled');
});

test('invalid and unchanged incomplete media cannot become a discovered ready episode', async () => {
  let calls = 0;
  const fx = await fixture({ probe: async () => { calls++; return { format: { duration: 0 }, streams: [] }; } });
  await media(fx, path.join('Paradise Kiss', 'S01E01.mp4'));
  await runScan(fx.manager); await runScan(fx.manager);
  assert.equal(calls, 1, 'unchanged invalid downloads reuse their failed fingerprint');
  fx.manager.scan({force:true});await fx.manager.activeScan;assert.equal(calls,2,'an explicit rescan rechecks failed files');assert.equal(fx.manager.getEpisodes().length, 0);
  assert.equal(fx.manager.publicSummary().scan.errorCount, 1);
  const saved = JSON.parse(await readFile(path.join(fx.root, 'data', 'catalogue.json'), 'utf8'));
  assert.equal(Object.keys(saved.errors).length, 1);
});
