import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Write JSON via temp file + fsync + rename so readers never see a partial file. Mode 600. */
export async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fh = await fs.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(data, null, 2) + '\n');
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await fs.rename(tmp, path);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  await fs.chmod(path, 0o600);
}

export interface LockOptions {
  /** Give up acquiring after this long. */
  timeoutMs?: number;
  /**
   * A lock whose owner process is gone is broken after 1s; an unreadable one after staleMs;
   * any lock older than staleMs * 4 (hung owner) is broken too.
   */
  staleMs?: number;
  pollMs?: number;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Cross-process exclusive lock using O_EXCL creation of `<path>.lock`.
 * Runs `fn` while holding it and always releases it.
 */
export async function withFileLock<T>(path: string, fn: () => Promise<T>, opts: LockOptions = {}): Promise<T> {
  const { timeoutMs = 60_000, staleMs = 30_000, pollMs = 50 } = opts;
  const lockPath = `${path}.lock`;
  await ensureDir(dirname(lockPath));
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }));
      await fh.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      await breakIfStale(lockPath, staleMs);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for lock ${lockPath}`);
      await sleep(pollMs + Math.random() * pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    // Only remove the lock if it is still ours.
    try {
      const cur = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { token?: string };
      if (cur.token === token) await fs.rm(lockPath, { force: true });
    } catch {
      /* already gone */
    }
  }
}

async function breakIfStale(lockPath: string, staleMs: number): Promise<void> {
  try {
    const stat = await fs.stat(lockPath);
    const age = Date.now() - stat.mtimeMs;
    let pid: number | undefined;
    try {
      pid = (JSON.parse(await fs.readFile(lockPath, 'utf8')) as { pid?: number }).pid;
    } catch {
      /* partially written; rely on age */
    }
    const ownerGone = pid !== undefined && !pidAlive(pid);
    if ((ownerGone && age > 1000) || (pid === undefined && age > staleMs) || age > staleMs * 4) {
      await fs.rm(lockPath, { force: true });
    }
  } catch {
    /* lock vanished between checks */
  }
}
