import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import { unlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import os from 'node:os';

const bootTime = () => Date.now() - os.uptime() * 1000;

export const defaultIsAlive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};

export function lockPathFor(stateRoot) { return path.join(path.resolve(stateRoot), 'data', 'neon.lock'); }

async function readOwner(file) {
  try {
    const text = await readFile(file, 'utf8');
    const owner = JSON.parse(text);
    return Number.isInteger(owner?.pid) ? owner : { corrupt: true };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { corrupt: true };
  }
}

/**
 * Exclusive single-writer lock holding the owner pid. Throws an error with code ELOCKED
 * (and .pid) when a live process owns it. A lock of a dead process is stale and is replaced.
 */
export async function acquireLock(file, { pid = process.pid, isAlive = defaultIsAlive, corruptGraceMs = 2000 } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const token = randomBytes(8).toString('hex');
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const handle = await open(file, 'wx');
      try { await handle.writeFile(JSON.stringify({ pid, token, startedAt: Date.now() })); } finally { await handle.close(); }
      const mine = await readOwner(file);
      if (mine?.token !== token) continue; // somebody else replaced it in a race
      let released = false;
      const releaseSync = () => {
        if (released) return; released = true;
        try { if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file); } catch { /* already gone */ }
      };
      return { file, pid, token, releaseSync, release: async () => releaseSync() };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const owner = await readOwner(file);
    if (!owner) continue;
    if (owner.corrupt) {
      const age = await stat(file).then(s => Date.now() - s.mtimeMs, () => Infinity);
      if (age < corruptGraceMs) { const e = new Error('NEON TV state lock is being written by another process'); e.code = 'ELOCKED'; throw e; }
    } else if (!(Number(owner.startedAt) < bootTime() - 5000) && isAlive(owner.pid)) {
      // A lock written before the last OS boot is always stale: Windows reuses pids after a reboot.
      const e = new Error(`NEON TV state is owned by process ${owner.pid}`); e.code = 'ELOCKED'; e.pid = owner.pid; throw e;
    }
    await unlink(file).catch(() => {}); // stale: owner is dead
  }
  const e = new Error('Could not acquire NEON TV state lock'); e.code = 'ELOCKED'; throw e;
}
