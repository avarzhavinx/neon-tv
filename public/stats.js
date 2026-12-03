import {createViewScope, escapeText} from './view-scope.js';
import {displayAiringTitle} from './titles.js';

const plural = (value, one, few, many) => {
  const number = Math.abs(Math.trunc(Number(value) || 0));
  const mod10 = number % 10;
  const mod100 = number % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
};

const hours = value => Number(value || 0).toLocaleString('ru-RU', {maximumFractionDigits: 1});
const clock = (time, zone) => new Intl.DateTimeFormat('ru-RU', {timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(time);
const showHref = item => item.showId ? `/shows/${encodeURIComponent(item.showId)}` : '/collection';
const filmHref = film => film.filmId ? `/cinema#${encodeURIComponent(film.filmId)}` : '/cinema';

function barRow({label, value, max, href}) {
  const width = max > 0 ? Math.max(2, Math.round(value / max * 100)) : 0;
  const inner = `<a href="${href}">${escapeText(label)}</a><span class="stats-bar"><i style="width:${width}%"></i></span><b>${escapeText(String(value))}</b>`;
  return `<div class="stats-row">${inner}</div>`;
}

function renderBigCards(data) {
  const totalHours = [...(data.hoursByShow || [])].reduce((sum, item) => sum + item.hours, 0) +
    (data.films?.films || []).reduce((sum, item) => sum + item.hours, 0);
  const cards = [
    {label: 'Часов в эфире', value: hours(totalHours), note: 'за всё время'},
    {label: 'Премьер', value: String(data.premieres ?? 0), note: 'первых показов'},
    {label: 'Повторов', value: String(data.repeats ?? 0), note: 'повторных показов'},
    {label: 'Кино показано', value: String(data.films?.count ?? 0), note: 'фильмов в эфире'},
  ];
  return cards.map(card => `<div class="stats-card"><strong>${escapeText(card.value)}</strong><span>${escapeText(card.label)}</span><small>${escapeText(card.note)}</small></div>`).join('');
}

function renderHistory(data) {
  const zone = data.timeZone || 'Europe/Rome';
  const item = data.onThisDay;
  if (!item) return `<p class="stats-empty">Архива за этот час ещё нет.</p>`;
  const href = item.kind === 'film' ? (item.filmId ? `/cinema#${encodeURIComponent(item.filmId)}` : '/cinema') : item.showId ? `/shows/${encodeURIComponent(item.showId)}` : '/programme';
  const time = Number.isFinite(item.start) ? `${clock(item.start, zone)}` : '';
  return `<p class="stats-history-line"><a href="${href}">${escapeText(displayAiringTitle(item))}</a>${time ? `<time>${escapeText(time)}</time>` : ''}</p>`;
}

function renderRotation(data) {
  const items = data.rotationProgress || [];
  if (!items.length) return `<p class="stats-empty">Круг пока не заполнен.</p>`;
  return items.map(item => {
    const width = item.total ? Math.round(item.aired / item.total * 100) : 0;
    return `<div class="stats-row"><a href="${showHref(item)}">${escapeText(item.title)}</a><span class="stats-bar"><i style="width:${Math.max(0, Math.min(100, width))}%"></i></span><b>${item.aired}/${item.total}</b></div>`;
  }).join('');
}

function renderTop(data) {
  const items = data.topShows || [];
  if (!items.length) return `<p class="stats-empty">Показов ещё не было.</p>`;
  return items.map((item, index) => `<div class="stats-row stats-rank"><i>${index + 1}</i><a href="${showHref(item)}">${escapeText(item.title)}</a><b>${hours(item.hours)} ч</b></div>`).join('');
}

function renderPremieres(data) {
  const premieres = data.premieres ?? 0;
  const repeats = data.repeats ?? 0;
  const total = premieres + repeats;
  if (!total) return `<p class="stats-empty">Показов ещё не было.</p>`;
  const ratio = data.premiereRatio == null ? 0 : data.premiereRatio;
  const percent = Math.round(ratio * 100);
  return `<p>${premieres} ${plural(premieres, 'премьера', 'премьеры', 'премьер')} · ${repeats} ${plural(repeats, 'повтор', 'повтора', 'повторов')} · доля премьер ${percent}%</p><div class="stats-split" role="img" aria-label="Доля премьер ${percent} процентов"><i style="width:${percent}%"></i></div>`;
}

function renderMarathon(data) {
  const run = data.longestMarathon;
  if (!run) return `<p class="stats-empty">Марафонов пока не было.</p>`;
  const duration = Number(run.hours) >= 1 ? `${hours(run.hours)} ч` : `${Math.round(Number(run.hours) * 60)} мин`;
  return `<p class="stats-marathon-line"><a href="${showHref(run)}">${escapeText(run.title)}</a> — ${run.count} ${plural(run.count, 'серия', 'серии', 'серий')} подряд · ${escapeText(duration)}</p>`;
}

function renderWeek(data) {
  const items = data.weekHoursByShow || [];
  if (!items.length) return `<p class="stats-empty">На этой неделе показов пока нет.</p>`;
  const max = Math.max(...items.map(item => item.hours), 0);
  return items.map(item => barRow({label: `${item.title} · ${hours(item.hours)} ч`, value: item.hours, max, href: showHref(item)})).join('');
}

function renderFilms(data) {
  const films = data.films?.films || [];
  if (!films.length) return `<p class="stats-empty">Фильмы в эфире ещё не шли.</p>`;
  return films.map(film => `<div class="stats-row"><a href="${filmHref(film)}">${escapeText(film.title)}</a><b>${film.airings} ${plural(film.airings, 'показ', 'показа', 'показов')}</b></div>`).join('');
}

export function mountView(root) {
  const scope = createViewScope(root);
  const bigCards = root.querySelector('#stats-big-cards');
  const status = root.querySelector('#stats-status');
  const history = root.querySelector('#stats-history');
  const historyBody = root.querySelector('#stats-history-body');
  if (!bigCards) return scope.dispose;

  function render(data) {
    status.hidden = true;
    bigCards.innerHTML = renderBigCards(data);
    historyBody.innerHTML = renderHistory(data);
    history.hidden = !data.onThisDay;
    root.querySelector('#stats-rotation').innerHTML = renderRotation(data);
    root.querySelector('#stats-top').innerHTML = renderTop(data);
    root.querySelector('#stats-premieres').innerHTML = renderPremieres(data);
    root.querySelector('#stats-marathon').innerHTML = renderMarathon(data);
    root.querySelector('#stats-week').innerHTML = renderWeek(data);
    root.querySelector('#stats-films').innerHTML = renderFilms(data);
  }

  async function refresh() {
    try {
      const response = await scope.fetch('/api/stats', {cache: 'no-store'});
      if (!response.ok) throw Error('stats');
      const data = await response.json();
      if (scope.disposed) return;
      render(data);
    } catch {
      if (scope.disposed) return;
      status.hidden = false;
      status.textContent = 'Не удалось получить статистику. Обнови страницу, чтобы попробовать ещё раз.';
    }
  }

  void refresh();
  scope.interval(() => { if (!document.hidden) void refresh(); }, 60_000);
  scope.listen(document, 'visibilitychange', () => { if (!document.hidden) void refresh(); });
  return scope.dispose;
}
