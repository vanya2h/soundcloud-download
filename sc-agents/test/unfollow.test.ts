import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SoundCloudClient } from '../src/client.js';
import { writeJsonAtomic } from '../src/fsutil.js';
import { MemoryPacer } from '../src/http.js';
import { parseCsv, parsePlan, readLog, runUnfollow, type LogEntry, type UnfollowOptions } from '../src/unfollow.js';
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

/** Fake api.soundcloud.com: /me/followings (paginated), /resolve, DELETE /me/followings/{urn}. */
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
    const del = /^\/me\/followings\/(soundcloud:users:\d+)$/.exec(url.pathname);
    if (method === 'DELETE' && del) {
      events.push(`delete ${del[1]}`);
      server.following.delete(del[1]);
      return new Response(null, { status: 200 });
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
  const deletes = () => m.calls.filter((c) => c.init?.method === 'DELETE').map((c) => decodeURIComponent(new URL(c.url).pathname.split('/').pop()!));
  const run = (o: Partial<UnfollowOptions> = {}, now?: () => number) => {
    // Pause sleeps are recorded separately from request sleeps so tests can see chunking.
    const pauses: number[] = [];
    const lines: string[] = [];
    const p = runUnfollow(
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
  const log = () => readLog(join(dir, 'plan.unfollow-log.jsonl'));
  return { client, calls: m.calls, events, sleeps, dir, planPath, run, writePlan, deletes, log };
}

const HEADER = 'username,link,reason,follows_back,last_upload,urn\n';
const planRows = (ns: number[]) => HEADER + ns.map((n) => `user${n},,inactive,no,2020-01-01,${urn(n)}`).join('\n') + '\n';
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('CSV plan parsing', () => {
  it('handles quoted fields, escaped quotes, embedded commas/newlines, CRLF and BOM', () => {
    const text = '﻿username,link,reason\r\n"a, b","https://soundcloud.com/a","said ""hi""\nthen left"\r\nc,https://soundcloud.com/c,\r\n\r\n';
    expect(parseCsv(text)).toEqual([
      ['username', 'link', 'reason'],
      ['a, b', 'https://soundcloud.com/a', 'said "hi"\nthen left'],
      ['c', 'https://soundcloud.com/c', ''],
    ]);
  });

  it('maps curator columns and the optional urn column', () => {
    const plan = parsePlan('Username,Link,Reason,follows_back,last_upload\nx,soundcloud.com/x,dead,no,2019\n');
    expect(plan).toEqual([{ row: 2, username: 'x', link: 'soundcloud.com/x', urn: null, reason: 'dead' }]);
    expect(() => parsePlan('username,reason\nx,y\n')).toThrow(/link" or "urn/);
    expect(() => parseCsv('a,"b\n')).toThrow(/unterminated/);
  });
});

describe('unfollow dry-run', () => {
  it('is the default and makes no DELETE calls (and writes no backup)', async () => {
    const s = await setup({ following: new Set([urn(1), urn(2), urn(3)]) });
    s.writePlan(planRows([1, 2]));
    const { summary } = await s.run();
    expect(summary).toMatchObject({ mode: 'dry_run', would_unfollow: 2, unfollowed: 0, backup: null });
    expect(s.deletes()).toEqual([]);
    expect(readdirSync(s.dir).some((f) => f.startsWith('followings-backup'))).toBe(false);
    const log = await s.log();
    expect(log.filter((e) => e.action === 'dry_run').map((e) => e.urn)).toEqual([urn(1), urn(2)]);
  });
});

describe('unfollow --apply', () => {
  it('unfollows in chunks with a pause between them and respects the daily cap', async () => {
    const s = await setup({ following: new Set(range(1, 12).map(urn)) });
    s.writePlan(planRows(range(1, 12)));
    const { summary, pauses } = await s.run({ apply: true, chunkSize: 4, pauseMs: 180_000, dailyCap: 10 });
    expect(s.deletes()).toEqual(range(1, 10).map(urn));
    expect(pauses).toEqual([180_000, 180_000]); // 4 + 4 + 2: two pauses, none after the last chunk
    const evs = s.events.filter((e) => !e.startsWith('list'));
    expect(evs.indexOf('pause 180000')).toBe(4);
    expect(summary).toMatchObject({ unfollowed: 10, deferred: 2, stopped: 'daily_cap', cap_remaining: 10 });

    // The cap is a rolling 24h window over the log: a second run now does nothing…
    const again = await s.run({ apply: true, chunkSize: 4, dailyCap: 10 });
    expect(again.summary).toMatchObject({ unfollowed: 0, cap_remaining: 0, deferred: 2, stopped: 'daily_cap' });
    expect(s.deletes()).toHaveLength(10);

    // …and 24h later the remaining two go.
    const later = await s.run({ apply: true, chunkSize: 4, dailyCap: 10 }, () => Date.now() + 24 * 3600_000 + 1000);
    expect(later.summary).toMatchObject({ unfollowed: 2, deferred: 0, stopped: null, skipped_already_unfollowed: 10 });
    expect(s.deletes()).toEqual(range(1, 12).map(urn));
  });

  it('writes the followings backup (fully paginated) before the first DELETE', async () => {
    const s = await setup({ following: new Set([1, 2, 3, 4, 5].map(urn)) });
    s.writePlan(planRows([2]));
    const { summary } = await s.run({ apply: true });
    expect(s.events.filter((e) => e === 'list')).toHaveLength(3); // 5 users, pages of 2
    const backup = JSON.parse(readFileSync(summary.backup!, 'utf8'));
    expect(backup.count).toBe(5);
    expect(backup.followings.map((u: { urn: string }) => u.urn)).toContain(urn(2));
    expect(summary.backup).toMatch(/followings-backup-\d{4}-\d\d-\d\dT[\d-]+Z\.json$/);
    expect(s.events.at(-1)).toBe(`delete ${urn(2)}`);
    expect(s.events.indexOf(`delete ${urn(2)}`)).toBeGreaterThan(s.events.lastIndexOf('list'));
  });

  it('aborts with no DELETE when the backup cannot be written', async () => {
    const s = await setup({ following: new Set([urn(1)]) });
    s.writePlan(planRows([1]));
    const blocker = join(s.dir, 'not-a-dir');
    writeFileSync(blocker, 'x');
    await expect(s.run({ apply: true, backupDir: blocker })).rejects.toThrow(/Aborting: could not write the followings backup/);
    expect(s.deletes()).toEqual([]);
  });

  it('aborts with no DELETE when listing followings fails', async () => {
    const s = await setup({
      following: new Set([urn(1)]),
      intercept: (m, u) => (m === 'GET' && u.pathname === '/me/followings' ? json({}, { status: 500 }) : undefined),
    });
    s.writePlan(planRows([1]));
    await expect(s.run({ apply: true })).rejects.toThrow(/Could not list current followings/);
    expect(s.deletes()).toEqual([]);
  });

  it('resume skips URNs the log already records as unfollowed', async () => {
    const s = await setup({ following: new Set([1, 2, 3].map(urn)) });
    s.writePlan(planRows([1, 2, 3]));
    // A previous run unfollowed user1 (SoundCloud still lists it, e.g. eventual consistency).
    const prior: LogEntry = {
      timestamp: new Date(Date.now() - 48 * 3600_000).toISOString(),
      run_id: 'old',
      mode: 'apply',
      action: 'unfollowed',
      reason: null,
      urn: urn(1),
      username: 'user1',
      link: null,
      http_status: 200,
      error: null,
    };
    writeFileSync(join(s.dir, 'plan.unfollow-log.jsonl'), JSON.stringify(prior) + '\n{"torn":');
    const { summary } = await s.run({ apply: true });
    expect(s.deletes()).toEqual([urn(2), urn(3)]);
    expect(summary).toMatchObject({ unfollowed: 2, skipped_already_unfollowed: 1 });
  });

  it('skips planned users who are not currently followed', async () => {
    const s = await setup({ following: new Set([urn(1)]) });
    s.writePlan(planRows([1, 9]));
    const { summary } = await s.run({ apply: true });
    expect(s.deletes()).toEqual([urn(1)]);
    expect(summary.skipped_not_following).toBe(1);
    const skip = (await s.log()).find((e) => e.urn === urn(9))!;
    expect(skip).toMatchObject({ action: 'skipped', reason: 'not_following', username: 'user9' });
  });

  it('honours 429 Retry-After, waits, then retries the DELETE', async () => {
    let first = true;
    const s = await setup({
      following: new Set([urn(1)]),
      intercept: (m) => {
        if (m === 'DELETE' && first) {
          first = false;
          return json({ error: 'rate' }, { status: 429, headers: { 'retry-after': '7' } });
        }
        return undefined;
      },
    });
    s.writePlan(planRows([1]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ unfollowed: 1, stopped: null });
    expect(s.calls.filter((c) => c.init?.method === 'DELETE')).toHaveLength(2);
    const waited = Math.max(...s.sleeps);
    expect(waited).toBeGreaterThan(6000);
    expect(waited).toBeLessThanOrEqual(7000);
  });

  it('stops cleanly after repeated 429s, and a later run resumes', async () => {
    let limited = true;
    const s = await setup(
      {
        following: new Set([1, 2, 3].map(urn)),
        intercept: (m, u) =>
          limited && m === 'DELETE' && u.pathname.endsWith(urn(2)) ? json({}, { status: 429, headers: { 'retry-after': '1' } }) : undefined,
      },
      { maxRetries: 2 },
    );
    s.writePlan(planRows([1, 2, 3]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ unfollowed: 1, stopped: 'rate_limited', deferred: 2 });
    expect(s.calls.filter((c) => c.init?.method === 'DELETE' && c.url.endsWith(urn(2)))).toHaveLength(3);
    expect(s.calls.some((c) => c.url.endsWith(urn(3)))).toBe(false);
    expect((await s.log()).find((e) => e.action === 'failed')).toMatchObject({ urn: urn(2), http_status: 429 });

    limited = false;
    const resumed = await s.run({ apply: true });
    expect(resumed.summary).toMatchObject({ unfollowed: 2, skipped_already_unfollowed: 1, stopped: null });
    expect(s.deletes().filter((u) => u === urn(1))).toHaveLength(1);
  });

  it('stops on 403 with a clear message', async () => {
    const s = await setup({
      following: new Set([1, 2].map(urn)),
      intercept: (m) => (m === 'DELETE' ? json({}, { status: 403 }) : undefined),
    });
    s.writePlan(planRows([1, 2]));
    const { summary } = await s.run({ apply: true });
    expect(summary).toMatchObject({ unfollowed: 0, stopped: 'auth', deferred: 2 });
    expect(summary.message).toMatch(/403/);
    expect(s.calls.filter((c) => c.init?.method === 'DELETE')).toHaveLength(1);
  });

  it('never writes the token to the log, backup or output', async () => {
    const s = await setup({ following: new Set([urn(1)]) });
    s.writePlan(planRows([1]));
    const { summary, lines } = await s.run({ apply: true });
    const all = readFileSync(join(s.dir, 'plan.unfollow-log.jsonl'), 'utf8') + readFileSync(summary.backup!, 'utf8') + lines.join('\n') + JSON.stringify(summary);
    expect(all).not.toContain('secret-user-token');
  });
});

describe('link resolution', () => {
  it('resolves links to URNs, logs and skips unresolved rows, and caches resolutions in the log', async () => {
    const s = await setup({
      following: new Set([urn(5), urn(6)]),
      links: { 'https://soundcloud.com/five': urn(5), 'https://soundcloud.com/six': urn(6) },
    });
    s.writePlan(
      'username,link,reason,follows_back,last_upload\n' +
        'five,https://soundcloud.com/five,x,no,2020\n' +
        'six,soundcloud.com/six,"quoted, reason",no,2020\n' +
        'gone,https://soundcloud.com/gone,x,no,2020\n' +
        'nothing,,x,no,2020\n',
    );
    const { summary } = await s.run({ apply: true });
    expect(s.deletes()).toEqual([urn(5), urn(6)]);
    expect(summary).toMatchObject({ unfollowed: 2, skipped_unresolved: 1, skipped_other: 1 });
    const log = await s.log();
    expect(log.filter((e) => e.action === 'resolved').map((e) => [e.link, e.urn])).toEqual([
      ['https://soundcloud.com/five', urn(5)],
      ['soundcloud.com/six', urn(6)],
    ]);
    expect(log.find((e) => e.username === 'gone')).toMatchObject({ action: 'skipped', reason: 'unresolved', http_status: 404 });
    expect(log.find((e) => e.username === 'nothing')).toMatchObject({ action: 'skipped', reason: 'no_link_or_urn' });
  });

  it('reuses resolutions from the log on a later run instead of calling /resolve again', async () => {
    const s = await setup({ following: new Set([urn(5)]), links: { 'https://soundcloud.com/five': urn(5) } });
    s.writePlan('username,link\nfive,soundcloud.com/five\n');
    await s.run();
    await s.run();
    expect(s.calls.filter((c) => c.url.includes('/resolve'))).toHaveLength(1);
  });

  it('skips a link that resolves to something other than a user', async () => {
    const s = await setup({
      following: new Set(),
      intercept: (m, u) => (u.pathname === '/resolve' ? json({ kind: 'track', urn: 'soundcloud:tracks:1' }) : undefined),
    });
    s.writePlan('username,link\nt,https://soundcloud.com/a/track\n');
    const { summary } = await s.run();
    expect(summary.skipped_unresolved).toBe(1);
    expect(existsSync(join(s.dir, 'plan.unfollow-log.jsonl'))).toBe(true);
  });
});
