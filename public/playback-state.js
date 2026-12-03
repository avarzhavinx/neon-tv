export function episodeKey(episode) {
  return episode ? `${episode.id}@${episode.start}` : '';
}

export function liveOffset(episode, now) {
  if (!episode || !Number.isFinite(now)) return 0;
  return Math.max(0, Math.min(Math.max(0, episode.duration - 0.2), (now - episode.start) / 1000));
}

export function broadcastPhase(episode, next, now) {
  if (!episode) {
    if (next && Number.isFinite(next.start) && now < next.start) return 'bumper';
    return 'connecting';
  }
  if (now < episode.end) return 'episode';
  if (next && Number.isFinite(next.start) && next.start > episode.end && now < next.start) return 'bumper';
  return 'stale';
}

export function scheduledBumper(episode, next, now) {
  if (broadcastPhase(episode, next, now) !== 'bumper') return null;
  return {next, secondsRemaining: Math.max(0, Math.ceil((next.start - now) / 1000))};
}

export function playbackToggleAction(intent, blocked = false) {
  return intent === 'play' && !blocked ? 'pause' : 'resume';
}

export const SLEEP_MINUTES = Object.freeze([15, 30, 60, 90]);
export function sleepState(deadline, now, fadeMs = 8000) {
  if (!Number.isFinite(deadline)) return { gain: 1, finished: false };
  const remaining = deadline - now;
  return { gain: Math.max(0, Math.min(1, remaining / fadeMs)), finished: remaining <= 0 };
}

export function playbackPresentation({ episode, next, now, intent, media, blocked, online, ready }) {
  const phase = broadcastPhase(episode, next, now);
  if (intent !== 'play') return { state: 'paused', text: 'Эфир на паузе', overlay: !ready, action: 'Продолжить эфир' };
  if (phase === 'bumper') return { state: 'bumper', text: 'Заставка', overlay: true, action: null };
  if (phase === 'stale') return { state: 'connecting', text: 'Подключаем следующую передачу', overlay: true, action: !online ? 'Повторить' : null };
  if (blocked) return { state: 'blocked', text: 'Эфир готов к просмотру', overlay: true, action: 'Смотреть со звуком' };
  if (!online) return { state: 'offline', text: ready ? 'Восстанавливаем связь с каналом' : 'Канал пока не отвечает', overlay: !ready, action: 'Повторить' };
  if (media?.status === 'error') return { state: 'error', text: media.message || 'Не удалось подготовить эфир', overlay: true, action: 'Повторить' };
  if (media && ['queued', 'encoding', 'preparing'].includes(media.status)) return { state: 'preparing', text: media.status === 'queued' ? 'Подключение ждёт своей очереди' : 'Подключаем выбранную дорожку', overlay: true, action: null };
  if (ready) return { state: 'playing', text: 'Прямой эфир', overlay: false, action: null };
  return { state: 'connecting', text: 'Подключаем эфир', overlay: true, action: null };
}
