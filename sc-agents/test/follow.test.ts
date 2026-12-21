import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SoundCloudClient } from '../src/client.js';
import { readFollowLog, runFollow, type FollowLogEntry, type FollowOptions } from '../src/follow.js';
import { writeJsonAtomic } from '../src/fsutil.js';
import { MemoryPacer } from '../src/http.js';
import { parsePlan } from '../src/unfollow.js';
import { json, mockFetch, tmpPaths } from './helpers.js';

const urn = (n: number) => `soundcloud:users:${n}`;
const user = (n: number) => ({ urn: urn(n), username: `user${n}`, permalink_url: `https://soundcloud.com/user${n}` });

interface Server {
  /** URNs currently followed. */
  following: Set<string>;
  /** soundcloud.com link → urn (missing = 404). */
  links?: Record<string, string>;
  /** Override per request; return undefined to fall through to the fake API. */
  intercept?: (method: string, url: URL, n: number) => Response | undefined;
}

/** Fake api.soundcloud.com: /me/followings (paginated), /resolve, POST /me/followings/{urn}. */
async function setup(server: Server, opts: { maxRetries?: number } = {}) {
  const paths = tmpPaths();
  writeFileSync(paths.envFile, 'SOUNDCLOUD_CLIENT_ID=a\nSOUNDCLOUD_CLIENT_SECRET=b\nSOUNDCLOUD_REDIRECT_URI=http://127.0.0.1:8765/\n');
  await writeJsonAtomic(paths.tokensFile, {
    user: { access_token: 'secret-user-token', refresh_token: 'r', expires_at: Date.now() + 3600_000, obtained_at: 0 },
  });
  const events: string[] = [];
  const m = mockFetch((raw, init, n) => {
    const method = init?.method ?? 'GET';
    const url = new URL(raw);
    const hit = server.intercept?.(method, url, n);
    if (hit) return hit;
    if (method === 'GET' && url.pathname === '/me/followings') {
      const all = [...server.following].map((u) => user(Number(u.split(':')[2])));
      const size = 2; // small pages to exercise pagination
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const next = offset + size < all.length ? `https://api.soundcloud.com/me/followings?offset=${offset + size}&linked_partitioning=true` : null;
      events.push('list');
      return json({ collection: all.slice(offset, offset + size), next_href: next });
    }
    if (method === 'GET' && url.pathname === '/resolve') {
      const target = server.links?.[url.searchParams.get('url')!];
      return target ? json({ kind: 'user', ...user(Number(target.split(':')[2])) }) : json({ error: 'nf' }, { status: 404 });
    }
    const post = /^\/me\/followings\/(soundcloud:users:\d+)$/.exec(url.pathname);
    if (method === 'POST' && post) {
      events.push(`post ${post[1]}`);
      server.following.add(post[1]);
      return json(user(Number(post[1].split(':')[2])), { status: 201 });
    }
    return json({ error: 'unexpected' }, { status: 500 });
  });
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);
  const client = SoundCloudClient.create({
    paths,
    fetch: m.fetch,
    pacer: new MemoryPacer(0, Date.now, sleep),
    http: { sleep, maxRetries: opts.maxRetries ?? 3, baseBackoffMs: 100, maxBackoffMs: 1000 },
  });
  const dir = paths.dir;
  const planPath = join(dir, 'plan.csv');
  const posts = () => m.calls.filter((c) => c.init?.method === 'POST').map((c) => decodeURIComponent(new URL(c.url).pathname.split('/').pop()!));
  const writes = () => m.calls.filter((c) => (c.init?.method ?? 'GET') !== 'GET');
  const run = (o: Partial<FollowOptions> = {}, now?: () => number) => {
    const pauses: number[] = [];
    const lines: string[] = [];
    const p = runFollow(
      client,
      { planPath, apply: false, ...o },
      {
        sleep: async (ms) => {
          pauses.push(ms);
          events.push(`pause ${ms}`);
        },
        now,
        print: (l) => lines.push(l),
      },
    );
    return p.then((summary) => ({ summary, pauses, lines }));
  };
  const writePlan = (csv: string) => writeFileSync(planPath, csv);
  const log = () => readFollowLog(join(dir, 'plan.follow-log.jsonl'));
  return { client, calls: m.calls, events, sleeps, dir, planPath, run, writePlan, posts, writes, log };
}

const HEADER = 'username,link,urn,reason\n';
const planRows = (ns: number[]) => HEADER + ns.map((n) => `user${n},,${urn(n)},keep-list-restore`).join('\n') + '\n';
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('follow dry-run', () => {
  it('is the default, sends no write and writes no backup', async () => {
    const s = await setup({ following: new Set([urn(3)]) });
    s.writePlan(planRows([1, 2, 3]));
    const { summary, lines } = await s.run();
    expect(summary).toMatchObject({ mode: 'dry_run', would_follow: 2, followed: 0, skipped_already_following: 1, backup: null });
    expect(s.writes()).toEqual([]);
    expect(readdirSync(s.dir).some((f) => f.startsWith('followings-backup'))).toBe(false);
    const log = await s.log();
    expect(log.filter((e) => e.action === 'dry_run').map((e) => e.urn)).toEqual([urn(1), urn(2)]);
    expect(lines.some((l) => l.startsWith('already-followed') && l.includes(urn(3)))).toBe(true);
  });
});

describe('follow --apply', () => {
  it('follows in chunks with a pause between them and respects the daily cap', async () => {
    const s = await setup({ following: new Set() });
    s.writePlan(planRows(range(1, 12)));
    const { summary, pauses } = await s.run({ apply: true, chunkSize: 4, pauseMs: 180_000, dailyCap: 10 });
    expect(s.posts()).toEqual(range(1, 10).map(urn));
    expect(pauses).toEqual([180_000, 180_000]);
    const evs = s.events.filter((e) => !e.startsWith('list'));
    expect(evs.indexOf('pause 180000')).toBe(4);
    expect(summary).toMatchObject({ followed: 10, deferred: 2, stopped: 'daily_cap', cap_remaining: 10 });

    const again = await s.run({ apply: true, chunkSize: 4, dailyCap: 10 });
    expect(again.summary).toMatchObject({ followed: 0, cap_remaining: 0, deferred: 2, stopped: 'daily_cap' });
    expect(s.posts()).toHaveLength(10);

    const later = await s.run({ apply: true, chunkSize: 4, dailyCap: 10 }, () => Date.now() + 24 * 3600_000 + 1000);
    expect(later.summary).toMatchObject({ followed: 2, deferred: 0, stopped: null, skipped_already_followed: 10 });
    expect(s.posts()).toEqual(range(1, 12).map(urn));
  });

  it('uses the same defaults as unfollow: 50 per chunk, 180 s pause, 150 per 24h', async () => {
    const s = await setup({ following: new Set() });
    s.writePlan(planRows(range(1, 160)));
    const { summary, pauses } = await s.run({ apply: true });
    expect(summary).toMatchObject({ followed: 150, deferred: 10, stopped: 'daily_cap' });
    expect(pauses).toEqual([180_000, 180_000]);
  });

  it('writes the followings backup (fully paginated) before the first POST', async () => {
    const s = await setup({ following: new Set([1, 2, 3, 4, 5].map(urn)) });
    s.writePlan(planRows([9]));
    const { summary } = await s.run({ apply: true });
    expect(s.events.filter((e) => e === 'list')).toHaveLength(3);
    const backup = JSON.parse(readFileSync(summary.backup!, 'utf8'));
    expect(backup.count).toBe(5);
    expect(summary.backup).toMatch(/followings-backup-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
    expect(s.events.at(-1)).toBe(`post ${urn(9)}`);
    expect(s.events.indexOf(`post ${urn(9)}`)).toBeGreaterThan(s.events.lastIndexOf('list'));
  });

  it('aborts with no POST when the backup cannot be written', async () => {
    const s = await setup({ following: new Set() });
    s.writePlan(planRows([1]));
    const blocker = join(s.dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    await expect(s.run({ apply: true, backupDir: blocker })).rejects.toThrow(/Aborting: could not write the followings backup/);
    expect(s.writes()).toEqual([]);
  });

  it('aborts with no POST when listing followings fails', async () => {
    const s = await setup({
      following: new Set(),
      intercept: (m, u) => (m === 'GET' && u.pathname === '/me/followings' ? json({}, { status: 500 }) : undefined),
    });
    s.writePlan(planRows([1]));
    await expect(s.run({ apply: true })).rejects.toThrow(/Could not list current followings/);
    expect(s.writes()).toEqual([]);
  });

  it('reports already-followed users and sends them no POST', async () => {
    const s = await setup({ following: new Set([urn(1)]) });
    s.writePlan(planRows([1, 2]));
    const { summary } = await s.run({ apply: true });
    expect(s.posts()).toEqual([urn(2)]);
    expect(summary).toMatchObject({ followed: 1, skipped_already_following: 1 });
    expect((await s.log()).find((e) => e.urn === urn(1))).toMatchObject({ action: 'skipped', reason: 'already_following' });
  });

  it('resume skips URNs the log already records as followed', async () => {
    const s = await setup({ following: new Set() });
    s.writePlan(planRows([1, 2, 3]));
    // A previous run followed user1 (SoundCloud does not list it yet, e.g. eventual consistency).
    const prior: FollowLogEntry = {
      timestamp: new Date(Date.now() - 48 * 3600_000).toISOString(),
      run_id: 'old',
      mode: 'apply',
      action: 'followed',
      reason: null,
      urn: urn(1),
      username: 'user1',
      link: null,
      http_status: 200,
      error: null,
    };
    writeFileSync(join(s.dir, 'plan.follow-log.jsonl'), JSON.stringify(prior) + '\n{"torn":');
    const { summary } = await s.run({ apply: true });
    expect(s.posts()).toEqual([urn(2), urn(3)]);
    expect(summary).toMatchObject({ followed: 2, skipped_already_followed: 1 });
  });

  it('honours 429 Retry-After, waits, then retries the POST', async () => {
    let first = true;
    const s = await setup({
      following: new Set(),
      intercept: (m) => {
        if (m === 'POST' && first) {
          first = false;
          return json({ error: 'rate' }, { status: 429, headers: { 'retry-after': '7' } });
        }
        return undefined;
      },
    });
    s.writePlan(planRows([1]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ followed: 1, stopped: null });
    expect(s.calls.filter((c) => c.init?.method === 'POST')).toHaveLength(2);
    const waited = Math.max(...s.sleeps);
    expect(waited).toBeGreaterThan(6000);
    expect(waited).toBeLessThanOrEqual(7000);
  });

  it('stops cleanly after repeated 429s, and a later run resumes', async () => {
    let limited = true;
    const s = await setup(
      {
        following: new Set(),
        intercept: (m, u) =>
          limited && m === 'POST' && u.pathname.endsWith(urn(2)) ? json({}, { status: 429, headers: { 'retry-after': '1' } }) : undefined,
      },
      { maxRetries: 2 },
    );
    s.writePlan(planRows([1, 2, 3]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ followed: 1, stopped: 'rate_limited', deferred: 2 });
    expect(s.calls.filter((c) => c.init?.method === 'POST' && c.url.endsWith(urn(2)))).toHaveLength(3);
    expect(s.calls.some((c) => c.url.endsWith(urn(3)))).toBe(false);
    expect((await s.log()).find((e) => e.action === 'failed')).toMatchObject({ urn: urn(2), http_status: 429 });

    limited = false;
    const resumed = await s.run({ apply: true });
    // user1 is now both followed on SoundCloud and in the log: the log check comes first.
    expect(resumed.summary).toMatchObject({ followed: 2, skipped_already_followed: 1, stopped: null });
    expect(s.posts().filter((u) => u === urn(1))).toHaveLength(1);
  });

  it('stops on 403 with a clear message', async () => {
    const s = await setup({
      following: new Set(),
      intercept: (m) => (m === 'POST' ? json({}, { status: 403 }) : undefined),
    });
    s.writePlan(planRows([1, 2]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ followed: 0, stopped: 'auth', deferred: 2 });
    expect(summary.message).toMatch(/403/);
    expect(s.calls.filter((c) => c.init?.method === 'POST')).toHaveLength(1);
  });

  it('only ever sends POST /me/followings/{urn} as a write', async () => {
    const s = await setup({ following: new Set([urn(1)]) });
    s.writePlan(planRows([1, 2, 3]));
    await s.run({ apply: true });
    for (const c of s.writes()) {
      expect(c.init?.method).toBe('POST');
      expect(new URL(c.url).pathname).toMatch(/^\/me\/followings\/soundcloud:users:\d+$/);
    }
    expect(s.writes()).toHaveLength(2);
  });

  it('never writes the token to the log, backup or output', async () => {
    const s = await setup({ following: new Set() });
    s.writePlan(planRows([1]));
    const { summary, lines } = await s.run({ apply: true });
    const all = readFileSync(join(s.dir, 'plan.follow-log.jsonl'), 'utf8') + readFileSync(summary.backup!, 'utf8') + lines.join('\n') + JSON.stringify(summary);
    expect(all).not.toContain('secret-user-token');
  });
});

describe('follow link resolution', () => {
  it('resolves links to URNs and skips unresolved rows', async () => {
    const s = await setup({ following: new Set(), links: { 'https://soundcloud.com/five': urn(5) } });
    s.writePlan('username,link\nfive,soundcloud.com/five\ngone,https://soundcloud.com/gone\nnothing,\n');
    const { summary } = await s.run({ apply: true });
    expect(s.posts()).toEqual([urn(5)]);
    expect(summary).toMatchObject({ followed: 1, skipped_unresolved: 1, skipped_other: 1 });
    const log = await s.log();
    expect(log.find((e) => e.username === 'gone')).toMatchObject({ action: 'skipped', reason: 'unresolved', http_status: 404 });
  });

  it('checks the link against the urn when a row has both, and skips a mismatch', async () => {
    const s = await setup({ following: new Set(), links: { 'https://soundcloud.com/a': urn(1), 'https://soundcloud.com/b': urn(99) } });
    s.writePlan(HEADER + `a,https://soundcloud.com/a,${urn(1)},x\nb,https://soundcloud.com/b,${urn(2)},x\n`);
    const { summary } = await s.run({ apply: true });
    expect(s.calls.filter((c) => c.url.includes('/resolve'))).toHaveLength(2);
    expect(s.posts()).toEqual([urn(1)]);
    expect(summary).toMatchObject({ followed: 1, skipped_unresolved: 1 });
    expect((await s.log()).find((e) => e.username === 'b' && e.action === 'skipped')).toMatchObject({ action: 'skipped', reason: 'unresolved', urn: urn(2) });
  });

  it('falls back to the urn when the link no longer resolves', async () => {
    const s = await setup({ following: new Set(), links: {} });
    s.writePlan(HEADER + `a,https://soundcloud.com/renamed,${urn(1)},x\n`);
    const { summary, lines } = await s.run({ apply: true });
    expect(s.posts()).toEqual([urn(1)]);
    expect(summary.followed).toBe(1);
    expect(lines.some((l) => l.includes('using urn'))).toBe(true);
  });
});

describe('restore-keep-list plan', () => {
  it('ships exactly the 12 keep-list accounts', () => {
    const plan = parsePlan(readFileSync(join(import.meta.dirname, '..', 'plans', 'restore-keep-list.csv'), 'utf8'));
    expect(plan).toHaveLength(12);
    expect(new Set(plan.map((r) => r.urn)).size).toBe(12);
    for (const r of plan) {
      expect(r.urn).toMatch(/^soundcloud:users:\d+$/);
      expect(r.link).toMatch(/^https:\/\/soundcloud\.com\/[\w-]+$/);
      expect(r.reason).toBe('keep-list-restore');
    }
    expect(plan.map((r) => r.urn)).toEqual(
      [953548546, 1729729784, 67960144, 1147418998, 7346235, 40938737, 8788773, 9221837, 313433756, 28657115, 135319595, 293204296].map(urn),
    );
  });
});
