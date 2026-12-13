import { describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from '../src/fsutil.js';
import { ApiError, FilePacer, HttpClient, MemoryPacer, parseRetryAfter, type Pacer } from '../src/http.js';
import { TokenStore } from '../src/tokens.js';
import { creds, json, mockFetch, tmpPaths } from './helpers.js';

async function setup(handler: Parameters<typeof mockFetch>[0], opts: { pacer?: Pacer } = {}) {
  const paths = tmpPaths();
  await writeJsonAtomic(paths.tokensFile, {
    user: { access_token: 'user-token', refresh_token: 'r1', expires_at: Date.now() + 3600_000, obtained_at: 0 },
  });
  const m = mockFetch(handler);
  const tokens = new TokenStore({ paths, credentials: () => creds, fetch: m.fetch });
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const pacer = opts.pacer ?? new MemoryPacer(0, Date.now, sleep);
  const http = new HttpClient({ tokens, pacer, paths, fetch: m.fetch, sleep, baseBackoffMs: 100, maxBackoffMs: 1000, maxRetries: 3 });
  return { http, calls: m.calls, sleeps, tokens, paths };
}

const apiCalls = (calls: { url: string }[]) => calls.filter((c) => c.url.startsWith('https://api.soundcloud.com'));

describe('HttpClient basics', () => {
  it('sends the OAuth header to the official API', async () => {
    const { http, calls } = await setup(() => json({ urn: 'soundcloud:users:1' }));
    await http.get('/me', { auth: 'user' });
    expect(calls[0].url).toBe('https://api.soundcloud.com/me');
    expect((calls[0].init!.headers as Record<string, string>).Authorization).toBe('OAuth user-token');
  });

  it('refuses hosts other than api.soundcloud.com', async () => {
    const { http } = await setup(() => json({}));
    await expect(http.get('https://api-v2.soundcloud.com/me')).rejects.toThrow(/non-official/);
  });

  it('follows a /resolve redirect within the official API only', async () => {
    const { http, calls } = await setup((url) =>
      url.includes('/resolve')
        ? new Response(null, { status: 302, headers: { location: 'https://api.soundcloud.com/tracks/soundcloud:tracks:9' } })
        : json({ kind: 'track', urn: 'soundcloud:tracks:9' }),
    );
    const r = await http.get<{ urn: string }>('/resolve', { query: { url: 'https://soundcloud.com/a/b' } });
    expect(r.urn).toBe('soundcloud:tracks:9');
    expect(calls).toHaveLength(2);

    const evil = await setup(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }));
    await expect(evil.http.get('/resolve', { query: { url: 'x' } })).rejects.toThrow(/non-official/);
  });
});

describe('pagination', () => {
  it('follows next_href with linked_partitioning until exhausted', async () => {
    const pages: Record<string, unknown> = {
      first: { collection: [{ n: 1 }, { n: 2 }], next_href: 'https://api.soundcloud.com/me/followers?cursor=b&linked_partitioning=true&limit=2' },
      b: { collection: [{ n: 3 }, { n: 4 }], next_href: 'https://api.soundcloud.com/me/followers?cursor=c&linked_partitioning=true&limit=2' },
      c: { collection: [{ n: 5 }], next_href: null },
    };
    const { http, calls } = await setup((url) => json(pages[new URL(url).searchParams.get('cursor') ?? 'first']));
    const items = await http.collect<{ n: number }>('/me/followers', { pageSize: 2 });
    expect(items.map((i) => i.n)).toEqual([1, 2, 3, 4, 5]);
    const first = new URL(calls[0].url);
    expect(first.searchParams.get('linked_partitioning')).toBe('true');
    expect(first.searchParams.get('limit')).toBe('2');
    expect(calls).toHaveLength(3);
  });

  it('stops fetching once max items are collected', async () => {
    let n = 0;
    const { http, calls } = await setup(() =>
      json({ collection: [{ n: ++n }, { n: ++n }], next_href: 'https://api.soundcloud.com/x?cursor=more' }),
    );
    const items = await http.collect('/x', { max: 3, pageSize: 2 });
    expect(items).toHaveLength(3);
    expect(calls).toHaveLength(2);
  });

  it('handles an empty collection', async () => {
    const { http } = await setup(() => json({ collection: [], next_href: null }));
    expect(await http.collect('/x')).toEqual([]);
  });
});

describe('retry and backoff', () => {
  it('honours 429 Retry-After by blocking the shared pacer, then retries', async () => {
    const blocks: number[] = [];
    const pacer: Pacer = { wait: async () => {}, block: async (u) => void blocks.push(u) };
    const { http, calls, paths } = await setup(
      (_u, _i, n) =>
        n === 1
          ? json({ error: 'rate' }, { status: 429, headers: { 'retry-after': '7', 'x-ratelimit-remaining': '0' } })
          : json({ ok: true }),
      { pacer },
    );
    const before = Date.now();
    expect(await http.get('/me')).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
    expect(blocks).toHaveLength(1);
    expect(blocks[0] - before).toBeGreaterThanOrEqual(7000);
    expect(blocks[0] - before).toBeLessThan(8000);
    expect(http.lastRateLimit?.status).toBe(429);
    const { readJson } = await import('../src/fsutil.js');
    expect(await readJson(paths.rateLimitFile)).toBeTruthy();
  });

  it('records X-Ratelimit headers', async () => {
    const { http } = await setup(() => json({}, { headers: { 'x-ratelimit-remaining': '42', 'x-ratelimit-limit': '100' } }));
    await http.get('/me');
    expect(http.lastRateLimit?.headers).toMatchObject({ 'x-ratelimit-remaining': '42', 'x-ratelimit-limit': '100' });
  });

  it('backs off exponentially on 5xx and network errors', async () => {
    const { http, calls, sleeps } = await setup((_u, _i, n) => {
      if (n === 1) throw new TypeError('fetch failed');
      if (n === 2) return json({}, { status: 503 });
      return json({ ok: true });
    });
    expect(await http.get('/me')).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(50);
    expect(sleeps[0]).toBeLessThanOrEqual(100);
    expect(sleeps[1]).toBeGreaterThanOrEqual(100);
    expect(sleeps[1]).toBeLessThanOrEqual(200);
  });

  it('gives up after maxRetries', async () => {
    const { http, calls } = await setup(() => json({}, { status: 500 }));
    const err = await http.get('/me').catch((e: ApiError) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
    expect(calls).toHaveLength(4);
  });

  it('does not retry other 4xx', async () => {
    const { http, calls } = await setup(() => json({}, { status: 404 }));
    await expect(http.get('/tracks/x')).rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
  });

  it('refreshes the user token once on 401 and retries', async () => {
    const { http, calls } = await setup((url, init) => {
      if (url.includes('oauth/token')) return json({ access_token: 'fresh', refresh_token: 'r2', expires_in: 3600 });
      const auth = (init!.headers as Record<string, string>).Authorization;
      return auth === 'OAuth fresh' ? json({ ok: true }) : json({}, { status: 401 });
    });
    expect(await http.get('/me', { auth: 'user' })).toEqual({ ok: true });
    expect(apiCalls(calls)).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes('oauth/token'))).toHaveLength(1);
  });
});

describe('pacing', () => {
  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('3', 0)).toBe(3000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter(null, 0)).toBeUndefined();
  });

  it('FilePacer reserves 1s slots across instances and respects blocks', async () => {
    const paths = tmpPaths();
    const t = 1_000_000;
    const sleeps: number[] = [];
    const mk = () => new FilePacer(paths.paceFile, 1000, () => t, async (ms) => void sleeps.push(ms));
    const [a, b, c] = [mk(), mk(), mk()];
    await a.wait();
    await b.wait();
    await c.wait();
    expect(sleeps).toEqual([1000, 2000]);
    await a.block(t + 10_000);
    await b.wait();
    expect(sleeps.at(-1)).toBe(10_000);
  });

  it('MemoryPacer spaces requests', async () => {
    const sleep = vi.fn(async () => {});
    const p = new MemoryPacer(1000, () => 0, sleep);
    await p.wait();
    await p.wait();
    expect(sleep).toHaveBeenCalledWith(1000);
  });
});
