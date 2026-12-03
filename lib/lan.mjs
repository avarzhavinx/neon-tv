import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

export const LIVE_PLAYLIST = '/live/neon.m3u8';
export const LIVE_LOGO = '/live/logo.png';
export const LIVE_SEGMENT = /^\/live\/seg\/([a-f0-9]{16}-\d{6}\.ts)$/;
const defaultAllowlist = ['192.0.2.0/24'];
const remoteGet = new Set(['/remote', '/remote.js', '/remote.css', '/api/remote/status']);
const remotePost = new Set(['/api/remote/pair', '/api/remote/cast', '/api/remote/volume']);

function ipv4Number(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function subnet(cidr) {
  const match = /^([^/]+)\/(\d{1,2})$/.exec(cidr);
  if (!match || !isIPv4(match[1]) || Number(match[2]) > 32) throw new Error('Invalid lan.allowlist IPv4 subnet: ' + cidr);
  const size = 2 ** (32 - Number(match[2]));
  const network = Math.floor(ipv4Number(match[1]) / size);
  return address => isIPv4(address) && Math.floor(ipv4Number(address) / size) === network;
}

function ipv4(address) {
  return address?.replace(/^::ffff:/i, '') ?? '';
}

export function isLoopback(address) {
  const ip = ipv4(address);
  return address === '::1' || (isIPv4(ip) && ip.startsWith('127.'));
}

export function configureLan(config = {}) {
  const enabled = config.enabled === true;
  const bind = enabled ? (config.bind ?? '0.0.0.0') : '127.0.0.1';
  if (!['127.0.0.1', '0.0.0.0'].includes(bind)) throw new Error('lan.bind must be 0.0.0.0 or 127.0.0.1');
  const allowlist = config.allowlist ?? defaultAllowlist;
  if (!Array.isArray(allowlist)) throw new Error('lan.allowlist must be an array of IPv4 subnets');
  const networks = allowlist.map(subnet);
  const allowsAddress = address => networks.some(includes => includes(ipv4(address)));

  function allowsConnection(req, port) {
    const localIp = ipv4(req.socket.localAddress);
    return enabled && bind === '0.0.0.0' &&
      allowsAddress(req.socket.remoteAddress) && allowsAddress(localIp) &&
      req.headers.host === localIp + ':' + port;
  }

  function allowsRequest(req, pathname, port) {
    return req.method === 'GET' && allowsConnection(req, port) &&
      (pathname === LIVE_PLAYLIST || pathname === LIVE_LOGO || LIVE_SEGMENT.test(pathname));
  }

  function allowsRemoteRequest(req, pathname, port) {
    return ((req.method === 'GET' && remoteGet.has(pathname)) ||
      (req.method === 'POST' && remotePost.has(pathname))) && allowsConnection(req, port);
  }

  function castInterfaces() {
    if (!enabled || bind === '127.0.0.1') return [];
    return Object.entries(networkInterfaces()).flatMap(([name, addresses]) => {
      if (config.interface && name !== config.interface) return [];
      return addresses.filter(item => !item.internal && allowsAddress(item.address))
        .map(item => ({ address: item.address, contains: subnet(item.cidr) }));
    });
  }

  return { enabled, bind, allowsAddress, allowsRequest, allowsRemoteRequest, castInterfaces, device: config.device };
}
