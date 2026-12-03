// NEON TV festive layer (New Year / Christmas). Pure decoration overlay; see festive.css.
// The pure helpers are exported so they can be tested without a DOM; the DOM part only runs in a browser.

export const DEFAULT_TIME_ZONE = 'Europe/Rome';
export const STORAGE_KEY = 'neon-tv:festive';
export const OVERRIDE_KEY = 'neon-tv:festive-override';

const formatters = new Map();
function wallParts(ms, timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatters.set(timeZone, fmt);
  }
  const p = {};
  for (const { type, value } of fmt.formatToParts(ms)) p[type] = Number(value);
  return p;
}
const wallAsUtc = (ms, tz) => { const p = wallParts(ms, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second); };
const zoneOffset = (ms, tz) => wallAsUtc(ms, tz) - Math.floor(ms / 1000) * 1000;

/** The instant (ms) at which Jan 1 00:00 of `year` begins in `timeZone`. */
export function newYearInstant(year, timeZone = DEFAULT_TIME_ZONE) {
  const wall = Date.UTC(year, 0, 1);
  let guess = wall - zoneOffset(wall, timeZone);
  guess = wall - zoneOffset(guess, timeZone);
  return guess;
}

/** True from Dec 1 through Jan 14 (inclusive) in the channel time zone. */
export function isFestiveSeason(ms, timeZone = DEFAULT_TIME_ZONE) {
  const { month, day } = wallParts(ms, timeZone);
  return month === 12 || (month === 1 && day <= 14);
}

const pad = n => String(n).padStart(2, '0');

/**
 * Countdown to the next Jan 1 00:00 in the channel zone, or a greeting for Jan 1..14.
 * Returns {mode:'countdown'|'greeting', year, days, hours, minutes, seconds, text}.
 */
export function newYearCountdown(ms, timeZone = DEFAULT_TIME_ZONE) {
  const { year, month, day } = wallParts(ms, timeZone);
  if (month === 1 && day <= 14) {
    return { mode: 'greeting', year, days: 0, hours: 0, minutes: 0, seconds: 0, text: `✨ С Новым ${year} годом!` };
  }
  const target = newYearInstant(year + 1, timeZone);
  const total = Math.max(0, Math.ceil((target - ms) / 1000));
  const days = Math.floor(total / 86400), hours = Math.floor(total % 86400 / 3600), minutes = Math.floor(total % 3600 / 60), seconds = total % 60;
  return { mode: 'countdown', year: year + 1, days, hours, minutes, seconds, text: `🎄 До Нового года: ${days} д ${pad(hours)}:${pad(minutes)}:${pad(seconds)}` };
}

/** Which year the badge should congratulate on. */
export function badgeYear(ms, timeZone = DEFAULT_TIME_ZONE) {
  const { year, month } = wallParts(ms, timeZone);
  return month === 1 ? year : year + 1;
}

/**
 * Decide whether the layer is on. `override` is '1'/'0'/null (URL or session), `stored` is '1'/'0'/null (saved toggle).
 * Returns {active, available}: `available` means the toggle button should be shown.
 */
export function resolveFestive({ now = Date.now(), timeZone = DEFAULT_TIME_ZONE, override = null, stored = null } = {}) {
  const inSeason = isFestiveSeason(now, timeZone);
  const forced = override === '1' || override === '0';
  const available = inSeason || override === '1';
  const choice = forced ? override : stored === '0' || stored === '1' ? stored : null;
  const active = choice === '0' ? false : choice === '1' ? true : inSeason;
  return { active: available && active, available };
}

// ---------------------------------------------------------------- DOM part
if (typeof document !== 'undefined' && typeof window !== 'undefined' && !window.__neonFestive) {
  window.__neonFestive = true;
  start();
}

function safe(fn, fallback = null) { try { return fn(); } catch { return fallback; } }

function start() {
  const root = document.documentElement;
  let timeZone = DEFAULT_TIME_ZONE;
  const params = new URLSearchParams(location.search);
  const urlOverride = params.get('festive');
  if (urlOverride === '1' || urlOverride === '0') safe(() => sessionStorage.setItem(OVERRIDE_KEY, urlOverride));
  const override = () => safe(() => sessionStorage.getItem(OVERRIDE_KEY));
  const stored = () => safe(() => localStorage.getItem(STORAGE_KEY));
  let state = resolveFestive({ timeZone, override: override(), stored: stored() });
  let on = state.active;

  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html) n.innerHTML = html; return n; };

  // ---- snow ----
  const canvas = el('canvas', 'fst-snow');
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  let flakes = [], raf = 0, last = 0, w = 0, h = 0;
  const COUNT = 55;
  const rand = (a, b) => a + Math.random() * (b - a);
  function seed(count) {
    flakes = Array.from({ length: count }, () => ({ x: rand(0, w), y: rand(0, h), r: rand(1.1, 3.2), vy: rand(14, 38), vx: rand(-6, 6), ph: rand(0, 6.28), sw: rand(0.4, 1.2) }));
  }
  function resize() {
    w = innerWidth; h = innerHeight;
    canvas.width = w; canvas.height = h;
    if (!flakes.length) seed(motion.matches ? 14 : COUNT);
    for (const f of flakes) { if (f.x > w) f.x = rand(0, w); if (f.y > h) f.y = rand(0, h); }
    if (on && motion.matches) paint();
  }
  function stageRect() {
    const s = document.getElementById('tv-stage');
    if (!s || s.closest('[hidden]')) return null;
    const r = s.getBoundingClientRect();
    return r.width && r.height ? r : null;
  }
  function paint() {
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(255,255,255,.88)';
    for (const f of flakes) { ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.2832); ctx.fill(); }
    const r = stageRect();
    if (r) ctx.clearRect(Math.floor(r.left) - 1, Math.floor(r.top) - 1, Math.ceil(r.width) + 2, Math.ceil(r.height) + 2); // never over the picture
  }
  function frame(t) {
    raf = 0;
    if (!on || document.hidden || motion.matches) return;
    const dt = Math.min(0.1, (t - last) / 1000 || 0.033);
    if (t - last >= 30) { // ~30 fps is plenty for snow
      last = t;
      for (const f of flakes) {
        f.ph += dt * f.sw;
        f.y += f.vy * dt; f.x += (f.vx + Math.sin(f.ph) * 10) * dt;
        if (f.y > h + 4) { f.y = -4; f.x = rand(0, w); }
        if (f.x > w + 4) f.x = -4; else if (f.x < -4) f.x = w + 4;
      }
      paint();
    }
    raf = requestAnimationFrame(frame);
  }
  function snowRun() {
    cancelAnimationFrame(raf); raf = 0;
    if (!on) { ctx.clearRect(0, 0, w, h); return; }
    if (motion.matches) { seed(14); paint(); return; }   // a few static flakes
    if (flakes.length < COUNT) seed(COUNT);
    if (!document.hidden) { last = 0; raf = requestAnimationFrame(frame); }
  }
  let repaintQueued = false;
  const repaint = () => { if (!motion.matches || !on || repaintQueued) return; repaintQueued = true; requestAnimationFrame(() => { repaintQueued = false; paint(); }); };
  addEventListener('resize', () => { resize(); });
  addEventListener('scroll', repaint, { passive: true });
  document.addEventListener('visibilitychange', snowRun);
  motion.addEventListener?.('change', () => { flakes = []; resize(); snowRun(); });

  // ---- decorations that live inside the persistent header/footer ----
  const countdown = el('div', 'fst-count');
  countdown.setAttribute('aria-hidden', 'true');
  const badge = el('div', 'fst-badge', '<s>✦</s><s>✦</s><s>✧</s><span></span>');
  badge.setAttribute('aria-hidden', 'true');
  const garland = el('div', 'fst-garland', '<i></i><i></i>');
  garland.setAttribute('aria-hidden', 'true');
  const hat = el('div', 'fst-hat', `<svg viewBox="0 0 38 32" width="38" height="32" aria-hidden="true" focusable="false"><path d="M5 27C5 14 13 4 27 3c-5 6-3 12 4 18l2 6z" fill="#d6262d" stroke="#8d1218" stroke-width="1"/><path d="M9 20C11 12 17 7 25 5" fill="none" stroke="#ff7a70" stroke-width="1.6" stroke-linecap="round" opacity=".7"/><rect x="2.5" y="22.5" width="32" height="8" rx="4" fill="#fff" stroke="#c5d4e4" stroke-width="1"/><circle cx="29" cy="4" r="4" fill="#fff" stroke="#c5d4e4" stroke-width="1"/></svg>`);
  const toggle = el('button', 'fst-toggle', '❄ Снег');
  toggle.type = 'button';
  toggle.title = 'Праздничное оформление: включить или выключить';
  toggle.addEventListener('click', () => {
    on = !on;
    safe(() => localStorage.setItem(STORAGE_KEY, on ? '1' : '0'));
    safe(() => { if (override() !== null) sessionStorage.setItem(OVERRIDE_KEY, on ? '1' : '0'); });
    apply();
  });

  function mount() {
    const masthead = document.querySelector('.portal-masthead');
    const now = document.querySelector('.portal-now');
    const footer = document.querySelector('.portal-footer');
    const mark = document.querySelector('.portal-wordmark span');
    if (masthead && garland.parentNode !== masthead) masthead.append(garland);
    if (now && countdown.parentNode !== now) now.append(countdown);
    if (footer && badge.parentNode !== footer) footer.append(badge);
    if (mark && hat.parentNode !== mark) mark.append(hat);
    if (!canvas.isConnected) document.body.append(canvas);
    if (!toggle.isConnected) document.body.append(toggle);
    return !!(masthead && now && footer && mark);
  }
  function ensureMounted() {
    if (mount()) return;
    const mo = new MutationObserver(() => { if (mount()) mo.disconnect(); });
    mo.observe(document.body, { childList: true, subtree: true });
  }

  // ---- countdown / badge text ----
  function tick() {
    if (!on || document.hidden) return;
    const t = Date.now();
    const c = newYearCountdown(t, timeZone);
    const html = c.mode === 'countdown'
      ? `🎄 До Нового года: <b>${c.days} д ${pad(c.hours)}:${pad(c.minutes)}:${pad(c.seconds)}</b>`
      : c.text;
    if (countdown.dataset.k !== html) { countdown.dataset.k = html; countdown.innerHTML = html; }
    const label = `С НОВЫМ ${badgeYear(t, timeZone)} ГОДОМ!`;
    const span = badge.lastChild;
    if (span.textContent !== label) span.textContent = label;
  }
  setInterval(tick, 1000);

  window.addEventListener('neon:player-state', event => {
    const tz = event.detail?.broadcast?.timeZone;
    if (typeof tz === 'string' && tz !== timeZone && safe(() => new Intl.DateTimeFormat('en', { timeZone: tz }))) { timeZone = tz; tick(); }
  });

  function apply() {
    state = resolveFestive({ timeZone, override: override(), stored: stored() });
    root.classList.toggle('festive-available', state.available);
    root.classList.toggle('festive', on && state.available);
    toggle.setAttribute('aria-pressed', String(on && state.available));
    if (state.available) { ensureMounted(); resize(); tick(); snowRun(); }
  }
  // the toggle click flips `on` itself; initial state comes from resolveFestive
  on = state.active;
  apply();
  // on = state.active may be false outside the season; clicking in an available layer then turns it on
}
