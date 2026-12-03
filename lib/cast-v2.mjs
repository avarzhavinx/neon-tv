import { connect } from 'node:tls';
import { randomBytes } from 'node:crypto';

export const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
export const IDLE_RECEIVER_APPS = new Set(['E8C28D3C']);
export const CAST_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
export const CAST_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';
export const CAST_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
export const CAST_MEDIA = 'urn:x-cast:com.google.cast.media';
const RECEIVER = 'receiver-0';
const MAX_FRAME = 64 * 1024;
const LOAD_RETRY_DELAY_MS = 4_000;

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value = Math.floor(value / 128);
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function stringField(field, value) {
  const body = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
}

// CastMessage protobuf, prefixed with its 32-bit big-endian byte length.
export function encodeCast(source, destination, namespace, payload) {
  const message = Buffer.concat([
    Buffer.from([8, 0]), stringField(2, source), stringField(3, destination),
    stringField(4, namespace), Buffer.from([40, 0]), stringField(6, JSON.stringify(payload)),
  ]);
  if (message.length > MAX_FRAME) throw new Error('Cast message is too large');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(message.length);
  return Buffer.concat([header, message]);
}

export function decodeCast(message) {
  let index = 0;
  function readVarint() {
    let value = 0;
    for (let shift = 0; shift <= 28 && index < message.length; shift += 7) {
      const byte = message[index++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid Cast varint');
  }
  const fields = new Map();
  while (index < message.length) {
    const key = readVarint(), field = Math.floor(key / 8), wire = key % 8;
    if (wire === 0) fields.set(field, readVarint());
    else if (wire === 2) {
      const length = readVarint();
      if (index + length > message.length) throw new Error('Incomplete Cast field');
      fields.set(field, message.subarray(index, index + length));
      index += length;
    } else if (wire === 1 || wire === 5) {
      index += wire === 1 ? 8 : 4;
    } else {
      throw new Error('Invalid Cast field');
    }
  }
  if (fields.get(5) !== 0 || !Buffer.isBuffer(fields.get(6))) return null;
  return {
    source: fields.get(2)?.toString(),
    destination: fields.get(3)?.toString(),
    namespace: fields.get(4)?.toString(),
    payload: JSON.parse(fields.get(6).toString()),
  };
}

export class CastChannel {
  constructor(socket) {
    this.socket = socket;
    this.id = 'sender-' + randomBytes(6).toString('hex');
    this.sequence = 0;
    this.pending = null;
    this.failure = null;
    let incoming = Buffer.alloc(0);
    const heartbeat = setInterval(() => this.send(RECEIVER, CAST_HEARTBEAT, { type: 'PING' }), 4_000);
    heartbeat.unref();
    socket.once('close', () => clearInterval(heartbeat));
    socket.on('data', chunk => {
      incoming = Buffer.concat([incoming, chunk]);
      try {
        while (incoming.length >= 4) {
          const length = incoming.readUInt32BE();
          if (!length || length > MAX_FRAME) throw new Error('Invalid Cast packet length');
          if (incoming.length < 4 + length) break;
          const frame = decodeCast(incoming.subarray(4, 4 + length));
          incoming = incoming.subarray(4 + length);
          if (frame) this.receive(frame);
        }
      } catch (error) { socket.destroy(error); }
    });
    socket.on('error', error => this.fail(error));
    socket.on('close', () => this.fail(new Error('Chromecast закрыл соединение.')));
  }

  send(destination, namespace, payload) {
    this.socket.write(encodeCast(this.id, destination, namespace, payload));
  }

  receive({ source, destination, namespace, payload }) {
    if (!payload || ![this.id, '*'].includes(destination)) return;
    if (namespace === CAST_HEARTBEAT && payload.type === 'PING') {
      this.send(source, CAST_HEARTBEAT, { type: 'PONG' });
      return;
    }
    const p = this.pending;
    if (p && p.destination === source && p.namespace === namespace && p.requestId === payload.requestId) p.finish(null, payload);
  }

  fail(error) {
    this.failure ??= error;
    this.pending?.finish(error);
  }

  request(destination, namespace, payload, timeoutMs = 6_000) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(new Error('Cast command already pending'));
    const requestId = ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        this.pending = null;
        clearTimeout(timeout);
        if (error) reject(error); else resolve(value);
      };
      this.pending = { requestId, destination, namespace, finish };
      const timeout = setTimeout(() => finish(new Error('Chromecast не ответил на ' + payload.type + '.')), timeoutMs);
      this.send(destination, namespace, { ...payload, requestId });
    });
  }

  close() {
    this.socket.destroy();
  }
}

async function openChannel(device) {
  // Consumer Cast receivers present a device certificate rather than a public
  // Web PKI certificate. Discovery and connection stay on the selected LAN.
  const socket = connect({ host: device.ip, localAddress: device.localAddress, port: 8009, rejectUnauthorized: false });
  const channel = new CastChannel(socket);
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => socket.destroy(new Error('Chromecast недоступен по TCP 8009.')), 5_000);
      socket.once('secureConnect', () => { clearTimeout(timeout); resolve(); });
      socket.once('error', error => { clearTimeout(timeout); reject(error); });
      socket.once('close', () => { clearTimeout(timeout); reject(new Error('Chromecast закрыл соединение.')); });
    });
    return channel;
  } catch (error) {
    channel.close();
    throw error;
  }
}

function receiverApplications(response) {
  if (response.type !== 'RECEIVER_STATUS' || !response.status || typeof response.status !== 'object' || Array.isArray(response.status) ||
      (response.status.applications !== undefined && !Array.isArray(response.status.applications))) {
    throw new Error('Chromecast вернул неоднозначный статус ресивера; действие отменено.');
  }
  const apps = response.status.applications ?? [];
  if (apps.some(app => !app || typeof app.appId !== 'string' || !app.appId || typeof app.transportId !== 'string' || !app.transportId)) {
    throw new Error('Chromecast вернул неоднозначный список приложений; действие отменено.');
  }
  return apps;
}

function mediaEntries(response) {
  if (response.type !== 'MEDIA_STATUS' || !Array.isArray(response.status) || response.status.some(item =>
    !item || typeof item !== 'object' || typeof item.playerState !== 'string')) {
    throw new Error('Chromecast вернул неоднозначный статус медиаплеера; действие отменено.');
  }
  return response.status;
}

function isPlayingReply(reply) {
  return reply.type === 'MEDIA_STATUS' && reply.status?.some(item => item.playerState && item.playerState !== 'IDLE');
}

export async function inspectCast(device, { open = openChannel } = {}) {
  const channel = await open(device);
  try {
    channel.send(RECEIVER, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    const receiver = await channel.request(RECEIVER, CAST_RECEIVER, { type: 'GET_STATUS' });
    const apps = receiverApplications(receiver);
    const app = apps.find(item => item.transportId);
    const result = {
      device: { ip: device.ip, name: device.name },
      appId: app?.appId ?? null,
      appName: app?.displayName ?? null,
      playerState: 'IDLE',
      currentTime: null,
      mediaSessionId: null,
      idleReason: receiver.status?.idleReason ?? null,
      volumeLevel: Number.isFinite(receiver.status?.volume?.level) ? receiver.status.volume.level : null,
      muted: typeof receiver.status?.volume?.muted === 'boolean' ? receiver.status.volume.muted : null,
      contentId: null,
    };
    // Other apps may implement different media namespaces.
    if (!app) return result;
    if (app.appId !== DEFAULT_MEDIA_RECEIVER) return { ...result, playerState: null };
    channel.send(app.transportId, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    const media = await channel.request(app.transportId, CAST_MEDIA, { type: 'GET_STATUS' });
    const entries = mediaEntries(media);
    const item = entries.find(entry => entry.playerState !== 'IDLE') ?? entries[0];
    if (!item) return result;
    return {
      ...result,
      playerState: item.playerState,
      currentTime: Number.isFinite(item.currentTime) ? item.currentTime : null,
      mediaSessionId: Number.isInteger(item.mediaSessionId) ? item.mediaSessionId : null,
      idleReason: item.idleReason ?? null,
      contentId: item.media?.contentId ?? null,
    };
  } finally { channel.close(); }
}

/** Read the receiver's current level and send the CASTV2 receiver SET_VOLUME command. */
export async function setCastVolume(device, action, expectedContentId, { open = openChannel } = {}) {
  if (!['up', 'down', 'mute'].includes(action)) throw new TypeError('Invalid volume action');
  const channel = await open(device);
  try {
    channel.send(RECEIVER, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    const receiverStatus = await channel.request(RECEIVER, CAST_RECEIVER, { type: 'GET_STATUS' });
    const before = receiverApplications(receiverStatus);
    const app = before.find(item => item.appId === DEFAULT_MEDIA_RECEIVER);
    if (!app) throw new Error('Включи эфир NEON TV перед настройкой громкости.');
    channel.send(app.transportId, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    const media = mediaEntries(await channel.request(app.transportId, CAST_MEDIA, { type: 'GET_STATUS' }));
    if (!media.some(item => item.playerState !== 'IDLE' && item.media?.contentId === expectedContentId)) {
      throw new Error('Громкость не изменена: Chromecast воспроизводит другой поток.');
    }
    const volume = receiverStatus.status.volume;
    const level = Number.isFinite(volume?.level) ? Math.min(1, Math.max(0, volume.level)) : 0.5;
    const next = action === 'up' ? Math.min(1, level + 0.05)
      : action === 'down' ? Math.max(0, level - 0.05) : level;
    const settings = action === 'mute'
      ? { muted: !Boolean(volume?.muted) }
      : { level: next };
    const reply = await channel.request(RECEIVER, CAST_RECEIVER, { type: 'SET_VOLUME', volume: settings });
    if (reply.type !== 'RECEIVER_STATUS' || !reply.status || typeof reply.status !== 'object') {
      throw new Error('Chromecast не подтвердил SET_VOLUME.');
    }
    const actual = reply.status.volume ?? {};
    return {
      level: Number.isFinite(actual.level) ? actual.level : next,
      muted: typeof actual.muted === 'boolean' ? actual.muted : (settings.muted ?? Boolean(volume?.muted)),
    };
  } finally { channel.close(); }
}

export async function sendCast(device, { action, url, logo, forceReload = false, open = openChannel, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const channel = await open(device);
  try {
    channel.send(RECEIVER, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    let apps = receiverApplications(await channel.request(RECEIVER, CAST_RECEIVER, { type: 'GET_STATUS' }));
    const busyApps = apps.filter(item => !IDLE_RECEIVER_APPS.has(item.appId));
    let app = busyApps.find(item => item.appId === DEFAULT_MEDIA_RECEIVER);
    if (action === 'start' && busyApps.length && (busyApps.length !== 1 || !app)) {
      throw new Error('Chromecast уже использует другое приложение; загрузка NEON TV отменена.');
    }
    if (!app && action === 'start') {
      const response = await channel.request(RECEIVER, CAST_RECEIVER, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER }, 12_000);
      apps = receiverApplications(response);
      if (apps.length !== 1 || apps[0].appId !== DEFAULT_MEDIA_RECEIVER) {
        throw new Error('Chromecast не подтвердил запуск Default Media Receiver.');
      }
      app = apps[0];
    }
    if (!app) return false;
    channel.send(app.transportId, CAST_CONNECTION, { type: 'CONNECT', connType: 0 });
    const beforeLoad = await channel.request(app.transportId, CAST_MEDIA, { type: 'GET_STATUS' });
    const currentItems = mediaEntries(beforeLoad);
    const playing = currentItems.filter(item => item.playerState !== 'IDLE');
    if (action === 'start' && playing.length) {
      if (playing.some(item => item.media?.contentId !== url)) {
        throw new Error('Chromecast уже воспроизводит другой или неизвестный поток; загрузка NEON TV отменена.');
      }
      if (!forceReload) return true;
    }
    if (action === 'stop') {
      const media = currentItems.find(item => item.media?.contentId === url && Number.isInteger(item.mediaSessionId));
      if (!media) return false;
      const reply = await channel.request(app.transportId, CAST_MEDIA, { type: 'STOP', mediaSessionId: media.mediaSessionId });
      if (reply.type !== 'MEDIA_STATUS') throw new Error('Chromecast отклонил STOP (' + reply.type + ').');
      return false;
    }
    const load = () => channel.request(app.transportId, CAST_MEDIA, {
      type: 'LOAD', autoplay: true, sessionId: app.sessionId,
      media: {
        contentId: url, contentType: 'application/x-mpegURL', streamType: 'LIVE', duration: -1,
        metadata: { metadataType: 0, title: 'NEON TV', images: [{ url: logo }] },
      },
    }, 15_000);
    let reply = await load();
    if (!isPlayingReply(reply)) {
      await delay(LOAD_RETRY_DELAY_MS);
      reply = await load();
    }
    if (!isPlayingReply(reply)) {
      throw new Error('Chromecast не загрузил эфир (' + reply.type + '). Проверь доступ к ' + url + ' с домашней сети.');
    }
    return true;
  } finally { channel.close(); }
}
