import { describe, expect, it } from 'vitest';
import { SoundCloudClient } from '../src/client.js';
import { parseEnv } from '../src/config.js';
import { writeJsonAtomic } from '../src/fsutil.js';
import { MemoryPacer } from '../src/http.js';
import * as ops from '../src/ops.js';
import { json, mockFetch, tmpPaths } from './helpers.js';
import { writeFileSync } from 'node:fs';

async function client(handler: Parameters<typeof mockFetch>[0]) {
  const paths = tmpPaths();
  writeFileSync(paths.envFile, 'SOUNDCLOUD_CLIENT_ID=a\nSOUNDCLOUD_CLIENT_SECRET=b\nSOUNDCLOUD_REDIRECT_URI=http://127.0.0.1:8765/\n');
  await writeJsonAtomic(paths.tokensFile, {
    user: { access_token: 't', refresh_token: 'r', expires_at: Date.now() + 3600_000, obtained_at: 0 },
  });
  const m = mockFetch(handler);
  return { c: SoundCloudClient.create({ paths, fetch: m.fetch, pacer: new MemoryPacer(0) }), calls: m.calls };
}

describe('parseEnv', () => {
  it('parses quotes, comments and export', () => {
    expect(parseEnv('# c\nexport A="x y"\nB=\'z\'\nC=1=2\n')).toEqual({ A: 'x y', B: 'z', C: '1=2' });
  });
});

describe('SoundCloudClient', () => {
  it('maps own tracks to engagement stats', async () => {
    const { c } = await client(() =>
      json({
        collection: [
          { urn: 'soundcloud:tracks:1', title: 'T', playback_count: 10, favoritings_count: 3, reposts_count: 2, comment_count: 1, extra: 'kept' },
        ],
        next_href: null,
      }),
    );
    expect(await ops.tracks(c)).toEqual([
      { urn: 'soundcloud:tracks:1', title: 'T', url: null, created_at: null, sharing: null, plays: 10, likes: 3, reposts: 2, comments: 1 },
    ]);
  });

  it('accepts track URN, id or URL for comments', async () => {
    const { c, calls } = await client((url) => {
      if (url.includes('/resolve')) return json({ kind: 'track', urn: 'soundcloud:tracks:77' });
      return json({ collection: [{ body: 'nice', user: { urn: 'soundcloud:users:2', username: 'u' } }], next_href: null });
    });
    await c.comments('soundcloud:tracks:5');
    await c.comments('6');
    const res = await ops.comments(c, 'https://soundcloud.com/x/y');
    expect(res[0]).toMatchObject({ body: 'nice', user: { username: 'u' } });
    const paths = calls.map((x) => new URL(x.url).pathname);
    expect(paths).toEqual([
      '/tracks/soundcloud:tracks:5/comments',
      '/tracks/soundcloud:tracks:6/comments',
      '/resolve',
      '/tracks/soundcloud:tracks:77/comments',
    ]);
    await expect(c.trackUrn('soundcloud:users:1')).rejects.toThrow(/Not a track/);
  });

  it('searches with q and a default limit', async () => {
    const { c, calls } = await client(() => json({ collection: [{ urn: 'soundcloud:users:1', username: 'dj' }], next_href: null }));
    const res = await ops.search(c, 'users', 'dj');
    expect(res[0]).toMatchObject({ urn: 'soundcloud:users:1', username: 'dj' });
    const u = new URL(calls[0].url);
    expect(u.pathname).toBe('/users');
    expect(u.searchParams.get('q')).toBe('dj');
    expect(u.searchParams.get('limit')).toBe('20');
  });
});
