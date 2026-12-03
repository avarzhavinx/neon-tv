import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { configureLan } from '../lib/lan.mjs';
import { discoverCast, selectCastDevice } from '../lib/cast-discovery.mjs';
import { inspectCast } from '../lib/cast-v2.mjs';

async function main() {
  const { values } = parseArgs({ options: {
    stop: { type: 'boolean' }, status: { type: 'boolean' }, device: { type: 'string' }, discover: { type: 'boolean' },
  } });
  const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
  if (values.status) {
    // Explicit status is a read-only LAN query; it never uses the server API,
    // launches an app, or sends a media command.
    const lan = configureLan({ ...config.lan, enabled: true });
    const device = await selectCastDevice(lan, values.device || lan.device);
    console.log(JSON.stringify(await inspectCast(device), null, 2));
    return;
  }
  if (values.discover) {
    const devices = await discoverCast(configureLan({ ...config.lan, enabled: true }));
    if (!devices.length) throw new Error('Chromecast не найден по mDNS.');
    console.table(devices.map(({ ip, name, localAddress }) => ({ ip, name, localAddress })));
    return;
  }
  const port = Number(process.env.NEON_PORT?.trim() || config.port || 8787);
  const local = 'http://127.0.0.1:' + port;
  const session = await fetch(local + '/api/session', { signal: AbortSignal.timeout(5_000) });
  if (!session.ok) throw new Error('Не удалось подключиться к NEON TV (' + session.status + ').');
  const { csrfToken } = await session.json();
  const response = await fetch(local + '/api/cast', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Neon-Token': csrfToken,
      Cookie: session.headers.get('set-cookie').split(';')[0],
    },
    body: JSON.stringify({ action: values.stop ? 'stop' : 'start', device: values.device }),
    signal: AbortSignal.timeout(50_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error ?? 'Команда Cast недоступна на этом сервере.');
  console.log(result.active ? 'NEON TV на телевизоре ' + result.device : 'Трансляция NEON TV остановлена.');
}

main().catch(error => {
  console.error(error.cause?.code === 'ECONNREFUSED' ? 'Запусти NEON TV перед использованием Cast.' : error.message);
  process.exitCode = 1;
});
