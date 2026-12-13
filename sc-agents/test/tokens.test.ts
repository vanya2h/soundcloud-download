import { promises as fs, statSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { TOKEN_URL } from '../src/config.js';
import { withFileLock, writeJsonAtomic } from '../src/fsutil.js';
import { AuthError, TokenStore } from '../src/tokens.js';
import { creds, formBody, json, mockFetch, tmpPaths } from './helpers.js';

const HOUR = 3600_000;

async function seedUser(paths: ReturnType<typeof tmpPaths>, expiresAt: number) {
  await writeJsonAtomic(paths.tokensFile, {
    user: { access_token: 'old-access', refresh_token: 'refresh-1', expires_at: expiresAt, obtained_at: 0 },
  });
}

describe('TokenStore user tokens', () => {
  it('returns a fresh token without network', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() + HOUR);
    const m = mockFetch(() => json({}));
    const store = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });
    expect(await store.getUserAccessToken()).toBe('old-access');
    expect(m.calls).toHaveLength(0);
  });

  it('refreshes an expired token, stores the rotated refresh token atomically with mode 600', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() - 1000);
    const m = mockFetch(() => json({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 3600 }));
    const store = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });

    expect(await store.getUserAccessToken()).toBe('new-access');
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].url).toBe(TOKEN_URL);
    const body = formBody(m.calls[0].init);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('refresh-1');
    expect(body.get('client_secret')).toBe(creds.clientSecret);

    const saved = JSON.parse(await fs.readFile(paths.tokensFile, 'utf8'));
    expect(saved.user.refresh_token).toBe('refresh-2');
    expect(saved.user.expires_at).toBeGreaterThan(Date.now() + HOUR - 5000);
    expect(statSync(paths.tokensFile).mode & 0o777).toBe(0o600);
    const leftovers = (await fs.readdir(paths.dir)).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    expect(leftovers).toEqual([]);
  });

  it('spends a single-use refresh token only once under concurrency', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() - 1000);
    const seen = new Set<string>();
    const m = mockFetch(async (_u, init) => {
      const rt = formBody(init).get('refresh_token')!;
      if (seen.has(rt)) return json({ error: 'invalid_grant' }, { status: 400 });
      seen.add(rt);
      await new Promise((r) => setTimeout(r, 50));
      return json({ access_token: 'new-access', refresh_token: 'refresh-2', expires_in: 3600 });
    });
    // Separate store instances stand in for separate agent processes sharing the file.
    const stores = Array.from({ length: 8 }, () => new TokenStore({ paths, credentials: () => creds, fetch: m.fetch }));
    const results = await Promise.all(stores.map((s) => s.getUserAccessToken()));
    expect(new Set(results)).toEqual(new Set(['new-access']));
    expect(m.calls).toHaveLength(1);
  });

  it('refreshUser after a 401 skips refreshing if another process already did', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() + HOUR);
    const m = mockFetch(() => json({ access_token: 'x', refresh_token: 'y', expires_in: 3600 }));
    const store = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });
    // Caller saw 401 with an older token; file already holds a newer fresh one.
    expect(await store.refreshUser('some-older-token')).toBe('old-access');
    expect(m.calls).toHaveLength(0);
    // Caller saw 401 with the current token: must refresh.
    expect(await store.refreshUser('old-access')).toBe('x');
    expect(m.calls).toHaveLength(1);
  });

  it('surfaces a login hint and keeps the store when refresh is rejected', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() - 1000);
    const m = mockFetch(() => json({ error: 'invalid_grant' }, { status: 400 }));
    const store = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });
    const err = await store.getUserAccessToken().catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.message).toMatch(/invalid_grant.*sc-agents login/);
    expect(err.message).not.toContain(creds.clientSecret);
    expect((await store.read()).user?.refresh_token).toBe('refresh-1');
  });

  it('errors with a login hint when no user is stored', async () => {
    const store = new TokenStore({ paths: tmpPaths(), credentials: () => creds, fetch: mockFetch(() => json({})).fetch });
    await expect(store.getUserAccessToken()).rejects.toThrow(/sc-agents login/);
  });
});

describe('TokenStore app (client-credentials) token', () => {
  it('requests once with Basic auth and caches across instances', async () => {
    const paths = tmpPaths();
    const m = mockFetch(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return json({ access_token: 'app-1', expires_in: 3600 });
    });
    const stores = Array.from({ length: 5 }, () => new TokenStore({ paths, credentials: () => creds, fetch: m.fetch }));
    const tokens = await Promise.all(stores.map((s) => s.getAppAccessToken()));
    expect(new Set(tokens)).toEqual(new Set(['app-1']));
    expect(m.calls).toHaveLength(1);
    const headers = m.calls[0].init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64')}`);
    expect(formBody(m.calls[0].init).get('grant_type')).toBe('client_credentials');

    // Later call in a "new process" uses the cache.
    const later = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });
    expect(await later.getAppAccessToken()).toBe('app-1');
    expect(m.calls).toHaveLength(1);
  });

  it('keeps the user token when caching an app token', async () => {
    const paths = tmpPaths();
    await seedUser(paths, Date.now() + HOUR);
    const store = new TokenStore({ paths, credentials: () => creds, fetch: mockFetch(() => json({ access_token: 'app-1' })).fetch });
    await store.getAppAccessToken();
    const file = await store.read();
    expect(file.user?.access_token).toBe('old-access');
    expect(file.app?.access_token).toBe('app-1');
  });
});

describe('withFileLock', () => {
  it('serialises critical sections', async () => {
    const paths = tmpPaths();
    let inside = 0;
    let maxInside = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withFileLock(paths.tokensFile, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 10));
          inside--;
        }),
      ),
    );
    expect(maxInside).toBe(1);
  });

  it('breaks a stale lock left by a dead process', async () => {
    const paths = tmpPaths();
    await fs.mkdir(paths.dir, { recursive: true });
    const lock = `${paths.tokensFile}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: 'dead', at: 0 }));
    const past = new Date(Date.now() - 5000);
    await fs.utimes(lock, past, past);
    expect(await withFileLock(paths.tokensFile, async () => 'ok', { timeoutMs: 2000 })).toBe('ok');
  });

  it('times out while a live owner holds the lock', async () => {
    const paths = tmpPaths();
    await fs.mkdir(paths.dir, { recursive: true });
    writeFileSync(`${paths.tokensFile}.lock`, JSON.stringify({ pid: process.pid, token: 'other', at: Date.now() }));
    await expect(withFileLock(paths.tokensFile, async () => 'never', { timeoutMs: 200 })).rejects.toThrow(/Timed out/);
  });
});
