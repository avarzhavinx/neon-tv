const SECONDS = 1000;
const SLATE_SECONDS = 6;

export function liveSource({ channel, findEpisode, transcoder, interstitials, slate, logger }) {
  let nextWarm = 0;
  let nextBoundary = 0;
  let generation = 0;
  const warm = async (item, warmingGeneration) => {
    const episode = item?.id && await findEpisode(item.id);
    if (generation === warmingGeneration && episode && (episode.audio?.length ?? episode.audioTracks) > 0) {
      await transcoder.prepare(episode, 0);
    }
  };

  function fallback(from, until = Infinity) {
    return { file: slate, from, end: Math.min(until, from + 2 * SLATE_SECONDS * SECONDS), offset: 0, loopSeconds: SLATE_SECONDS, slate: true };
  }

  async function resolve(from, { slateOnly = false } = {}) {
    let schedule;
    try {
      schedule = await channel.getSchedule({ now: from, count: 4 });
    } catch (error) {
      if (error.code !== 'EMPTY_LIBRARY') throw error;
      return fallback(from);
    }
    const { current, upcoming = [], phase } = schedule;
    if (phase !== 'bumper' && current?.start <= from && from < current.end) {
      const episode = await findEpisode(current.id);
      if (!slateOnly && episode && (episode.audio?.length ?? episode.audioTracks) > 0) {
        const release = transcoder.pin(episode, 0);
        try {
          const file = await transcoder.cachedFile(episode, 0);
          if (file) return { file, from, end: current.end, offset: (from - current.start) / SECONDS, release };
        } catch (error) {
          release();
          throw error;
        }
        release();
      }
      return fallback(from, current.end);
    }
    const filler = interstitials?.current(schedule);
    if (filler && !slateOnly && filler.media.status === 'ready') {
      const file = interstitials.file(filler.id);
      if (file) return { file, from, end: filler.end, offset: filler.offset ?? (from - filler.start) / SECONDS, loopSeconds: filler.loopSeconds };
    }
    const next = upcoming.find(item => item.start > from);
    const nextFiller = interstitials?.segments(schedule).find(item => item.start > from);
    return fallback(from, Math.min(next?.start ?? Infinity, filler?.end ?? Infinity, nextFiller?.start ?? Infinity));
  }

  async function prewarm(now) {
    if (now < nextWarm && now < nextBoundary) return;
    nextWarm = now + 20 * SECONDS;
    nextBoundary = Infinity;
    const currentGeneration = generation;
    try {
      const schedule = await channel.getSchedule({ now, count: 4 });
      if (currentGeneration !== generation) return;
      const { current, upcoming = [], phase } = schedule;
      const onAir = phase !== 'bumper';
      const nextItems = upcoming.slice(0, 2);
      nextBoundary = Math.min(Infinity, ...[onAir ? current?.end : null, ...nextItems.map(item => item.start)]
        .filter(value => Number.isFinite(value) && value > now));
      const livePriorities = new Map();
      if (onAir && current?.id) livePriorities.set(`${current.id}/0`, 100);
      for (const [index, item] of nextItems.entries()) {
        if (item?.id) {
          const key = `${item.id}/0`;
          livePriorities.set(key, Math.max(livePriorities.get(key) ?? -Infinity, 70 - index));
        }
      }
      transcoder.setLivePriorities?.(livePriorities);
      if (onAir) {
        await channel.recordAiring?.(current);
        if (currentGeneration !== generation) return;
        await warm(current, currentGeneration);
      }
      if (currentGeneration !== generation) return;
      interstitials?.prepare(schedule);
      // Protect and request these early even when a programme spans many HLS windows.
      await Promise.all(nextItems.map(item => warm(item, currentGeneration)));
    } catch (error) {
      if (currentGeneration !== generation) return;
      if (error.code === 'EMPTY_LIBRARY') transcoder.setLivePriorities?.(new Map());
      else logger.warn('live.prewarm.failed', error);
    }
  }

  function reset() {
    generation++;
    nextWarm = 0;
    nextBoundary = 0;
    transcoder.setLivePriorities?.(new Map());
  }

  return { resolve, fallback, prewarm, reset };
}
