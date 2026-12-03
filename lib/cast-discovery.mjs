import { createSocket } from 'node:dgram';
import { randomInt } from 'node:crypto';
import { isIPv4 } from 'node:net';

const SERVICE = '_googlecast._tcp.local';
const MULTICAST = '224.0.0.251';
const CAST_PORT = 8009;

export function discoveryQuery(id) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id);
  header.writeUInt16BE(1, 4);
  const labels = SERVICE.split('.').map(label => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)]));
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, 12, 0, 1])]);
}

function readName(packet, cursor) {
  const labels = [];
  let end = null;
  let length = 0;
  for (let steps = 0; steps < 128; steps++) {
    const size = packet[cursor++];
    if (size === undefined) break;
    if (size === 0) return { value: labels.join('.').toLowerCase(), end: end ?? cursor };
    if ((size & 0xc0) === 0xc0) {
      if (cursor >= packet.length) break;
      end ??= cursor + 1;
      cursor = ((size & 0x3f) << 8) | packet[cursor];
    } else {
      length += size + 1;
      if (size > 63 || length > 255 || cursor + size > packet.length) break;
      labels.push(packet.toString('utf8', cursor, cursor + size));
      cursor += size;
    }
  }
  throw new Error('Invalid mDNS name');
}

export function parseDiscovery(packet, id) {
  if (packet.length < 12 || packet.readUInt16BE() !== id || !(packet[2] & 0x80)) return [];
  let cursor = 12;
  const questions = packet.readUInt16BE(4);
  for (let i = 0; i < questions; i++) cursor = readName(packet, cursor).end + 4;
  const count = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
  const records = [];
  for (let i = 0; i < count; i++) {
    const owner = readName(packet, cursor);
    cursor = owner.end;
    if (cursor + 10 > packet.length) throw new Error('Incomplete mDNS record');
    const type = packet.readUInt16BE(cursor);
    const size = packet.readUInt16BE(cursor + 8);
    const data = cursor + 10;
    cursor = data + size;
    if (cursor > packet.length) throw new Error('Incomplete mDNS data');
    if (type === 12 && owner.value === SERVICE) {
      const target = readName(packet, data);
      if (target.end <= cursor) records.push({ type, name: target.value });
    }
    if (type === 33 && owner.value.endsWith('.' + SERVICE) && size >= 7 && packet.readUInt16BE(data + 4) === CAST_PORT) {
      const host = readName(packet, data + 6);
      if (host.end <= cursor) records.push({ type, name: owner.value, host: host.value });
    }
    if (type === 1 && size === 4) records.push({ type, host: owner.value, address: [...packet.subarray(data, cursor)].join('.') });
    if (type === 16 && owner.value.endsWith('.' + SERVICE)) {
      for (let start = data; start < cursor;) {
        const length = packet[start++];
        if (start + length > cursor) break;
        const entry = packet.toString('utf8', start, start + length);
        if (entry.startsWith('fn=')) records.push({ type, name: owner.value, label: entry.slice(3) });
        start += length;
      }
    }
  }
  return records;
}

function browse(iface, allowsAddress, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    const id = randomInt(1, 65536), request = discoveryQuery(id);
    const services = new Map(), addresses = new Map();
    const send = () => socket.send(request, 5353, MULTICAST, error => { if (error) finish(error); });
    let retry, timeout, done = false;
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(retry);
      clearTimeout(timeout);
      socket.close();
      if (error) return reject(error);
      const devices = [...services.values()].filter(item => item.host).flatMap(item => {
        const ip = addresses.get(item.host) ?? item.peer;
        return iface.contains(ip) && allowsAddress(ip) ? [{ ip, name: item.label || item.name.split('.')[0], localAddress: iface.address }] : [];
      });
      resolve(devices);
    }
    socket.on('error', finish);
    socket.on('message', (message, peer) => {
      if (peer.port !== 5353 || !iface.contains(peer.address) || !allowsAddress(peer.address)) return;
      let records;
      try { records = parseDiscovery(message, id); } catch { return; }
      for (const record of records) {
        if (record.type === 1) {
          addresses.set(record.host, record.address);
        } else {
          const prior = services.get(record.name) ?? {};
          services.set(record.name, { ...prior, ...record, ...(record.type === 33 ? { peer: peer.address } : {}) });
        }
      }
    });
    // RFC 6762 legacy-unicast queries take replies on this ephemeral port.
    socket.bind(0, iface.address, () => {
      try {
        socket.setMulticastInterface(iface.address);
        socket.setMulticastTTL(255);
        send();
        retry = setTimeout(send, 900);
      } catch (error) { finish(error); }
    });
    timeout = setTimeout(finish, timeoutMs);
  });
}

export async function discoverCast(lan, { timeoutMs = 3_000 } = {}) {
  const interfaces = lan.castInterfaces();
  if (!interfaces.length) throw new Error('Нет сетевого интерфейса для Cast. Проверь lan.enabled и lan.allowlist.');
  const results = await Promise.allSettled(interfaces.map(iface => browse(iface, lan.allowsAddress, timeoutMs)));
  const devices = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  if (!devices.length && results.every(result => result.status === 'rejected')) throw results[0].reason;
  return [...new Map(devices.map(device => [device.ip, device])).values()];
}

export async function selectCastDevice(lan, selection) {
  if (isIPv4(selection ?? '')) {
    const iface = lan.castInterfaces().find(item => item.contains(selection));
    if (!iface || !lan.allowsAddress(selection)) throw new Error('IP Chromecast должен быть в разрешённой локальной подсети.');
    return { ip: selection, localAddress: iface.address, name: selection };
  }
  const devices = await discoverCast(lan);
  const matches = selection ? devices.filter(device => device.name.toLowerCase() === selection.toLowerCase()) : devices;
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 || devices.length) {
    throw new Error('Укажи название или IP Chromecast. Найдены: ' + devices.map(device => device.name + ' (' + device.ip + ')').join(', '));
  }
  throw new Error('Chromecast не найден. Проверь Wi-Fi, mDNS UDP 5353 и исключения Happ.');
}
