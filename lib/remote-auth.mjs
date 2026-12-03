import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './http.mjs';

const COOKIE = 'neon_remote';
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const ATTEMPT_WINDOW = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_GLOBAL_ATTEMPTS = 50;
const MAX_SESSIONS = 20;
const hash = value => createHash('sha256').update(value).digest('hex');
const deriveKey = promisify(scrypt);
const pinHash = async (salt, value) => (await deriveKey(value, salt, 32)).toString('hex');

export function createRemoteAuth({ stateFile, now = Date.now, pin = String(randomInt(0, 1_000_000)).padStart(6, '0'), maxGlobalAttempts = MAX_GLOBAL_ATTEMPTS, maxSessions = MAX_SESSIONS } = {}) {
  if (!stateFile) throw new TypeError('stateFile is required');
  const globalLimit = Math.max(1, Math.trunc(Number(maxGlobalAttempts) || MAX_GLOBAL_ATTEMPTS));
  const sessionLimit = Math.max(1, Math.trunc(Number(maxSessions) || MAX_SESSIONS));
  let state = { version: 1, pinSalt: '', pinHash: '', sessions: [], attempts: {} };
  const pinSalt = randomBytes(16).toString('hex');
  let mutation = Promise.resolve();

  async function persist(next) {
    await mkdir(path.dirname(stateFile), { recursive: true });
    const temporary = stateFile + '.tmp';
    await writeFile(temporary, JSON.stringify(next) + '\n', 'utf8');
    await rename(temporary, stateFile);
    state = next;
  }

  function update(mutator) {
    const operation = mutation.then(async () => {
      const next = structuredClone(state);
      const outcome = await mutator(next);
      await persist(next);
      return outcome;
    });
    mutation = operation.catch(() => {});
    return operation;
  }

  async function init() {
    try { state = JSON.parse(await readFile(stateFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
    state.version = 1;
    const time = now();
    state.sessions = Array.isArray(state.sessions) ? state.sessions.filter(item => item && /^[a-f0-9]{64}$/.test(item.tokenHash) && Number.isFinite(item.expiresAt) && item.expiresAt > time) : [];
    while (state.sessions.length > sessionLimit) state.sessions.shift();
    state.attempts = state.attempts && typeof state.attempts === 'object' ? state.attempts : {};
    for (const ip of Object.keys(state.attempts)) {
      if (!state.attempts[ip] || time - state.attempts[ip].start >= ATTEMPT_WINDOW) delete state.attempts[ip];
    }
    state.attemptsGlobal = state.attemptsGlobal && Number.isFinite(state.attemptsGlobal.count) ? state.attemptsGlobal : { start: time, count: 0 };
    if (time - state.attemptsGlobal.start >= ATTEMPT_WINDOW) state.attemptsGlobal = { start: time, count: 0 };
    state.pinSalt = pinSalt;
    state.pinHash = await pinHash(pinSalt, pin);
    await persist(state);
  }

  function getPairingInfo() { return { pin }; }

  function cookieFrom(req) {
    return (req.headers.cookie || '').match(/(?:^|;\s*)neon_remote=([a-f0-9]{64})(?:;|$)/)?.[1];
  }

  async function pair(code, req, res) {
    const ip = req.socket.remoteAddress?.replace(/^::ffff:/i, '') || 'unknown';
    const time = now();
    const outcome = await update(async next => {
      for (const key of Object.keys(next.attempts)) {
        if (time - next.attempts[key].start >= ATTEMPT_WINDOW) delete next.attempts[key];
      }
      const attempt = next.attempts[ip];
      if (attempt && time - attempt.start < ATTEMPT_WINDOW && attempt.count >= MAX_ATTEMPTS) {
        throw new HttpError(429, 'Слишком много попыток. Попробуй ещё раз через 10 минут.', 'PAIR_RATE_LIMIT');
      }
      const global = next.attemptsGlobal && time - next.attemptsGlobal.start < ATTEMPT_WINDOW ? next.attemptsGlobal : { start: time, count: 0 };
      if (global.count >= globalLimit) {
        throw new HttpError(429, 'Слишком много попыток. Попробуй ещё раз через 10 минут.', 'PAIR_RATE_LIMIT');
      }
      const validCode = typeof code === 'string' && /^\d{6}$/.test(code) &&
        timingSafeEqual(Buffer.from(await pinHash(next.pinSalt, code), 'hex'), Buffer.from(next.pinHash, 'hex'));
      if (!validCode) {
        const current = attempt && time - attempt.start < ATTEMPT_WINDOW ? attempt : { start: time, count: 0 };
        next.attempts[ip] = { start: current.start, count: current.count + 1 };
        next.attemptsGlobal = { start: global.start, count: global.count + 1 };
        return { error: new HttpError(403, 'PIN не подошёл.', 'PAIR_PIN_INVALID') };
      }
      delete next.attempts[ip];
      next.attemptsGlobal = { start: time, count: 0 };
      const token = randomBytes(32).toString('hex');
      const expiresAt = time + SESSION_TTL;
      next.sessions = next.sessions.filter(item => item.expiresAt > time);
      next.sessions.push({ tokenHash: hash(token), expiresAt });
      while (next.sessions.length > sessionLimit) next.sessions.shift();
      return { token, expiresAt, body: { paired: true, expiresAt } };
    });
    if (outcome.error) throw outcome.error;
    res.setHeader('Set-Cookie', `${COOKIE}=${outcome.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`);
    return outcome.body;
  }

  function authorize(req) {
    const token = cookieFrom(req);
    if (!token) throw new HttpError(401, 'Введи PIN с экрана NEON TV.', 'REMOTE_AUTH_REQUIRED');
    const tokenHash = hash(token);
    const time = now();
    const session = state.sessions.find(item => item.expiresAt > time && timingSafeEqual(Buffer.from(item.tokenHash), Buffer.from(tokenHash)));
    if (!session) throw new HttpError(401, 'Сеанс пульта истёк. Подключи его заново.', 'REMOTE_SESSION_EXPIRED');
    return session;
  }

  return { init, getPairingInfo, pair, authorize };
}
