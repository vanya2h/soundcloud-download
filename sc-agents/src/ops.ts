import { promises as fs } from 'node:fs';
import type { SoundCloudClient, SearchKind } from './client.js';
import { readJson } from './fsutil.js';
import type { RateLimitSnapshot } from './http.js';
import { trackStats, userSummary, type Comment, type Playlist, type Track, type User } from './models.js';

/**
 * Shared read operations. The CLI and the MCP server both call these, so they
 * return the same JSON shapes.
 */

export async function health(client: SoundCloudClient) {
  const { paths, tokens } = client;
  const out: Record<string, unknown> = { config_dir: paths.dir };

  try {
    const st = await fs.stat(paths.envFile);
    out.credentials = { present: true, mode: (st.mode & 0o777).toString(8) };
  } catch {
    out.credentials = { present: false };
  }

  const file = await tokens.read();
  const now = Date.now();
  out.user_token = file.user
    ? { present: true, expires_in_s: Math.round((file.user.expires_at - now) / 1000), scope: file.user.scope ?? null }
    : { present: false, hint: 'Run: sc-agents login' };
  out.app_token = file.app
    ? { cached: true, expires_in_s: Math.round((file.app.expires_at - now) / 1000) }
    : { cached: false };

  if (file.user) {
    try {
      const me = await client.me();
      out.api = { ok: true, user: me.username, urn: me.urn };
    } catch (err) {
      out.api = { ok: false, error: (err as Error).message };
    }
  }

  const rl = client.http.lastRateLimit ?? (await readJson<RateLimitSnapshot>(paths.rateLimitFile));
  out.rate_limit = rl ? { observed_at: new Date(rl.at).toISOString(), last_status: rl.status, headers: rl.headers } : null;
  const pace = await readJson<{ next_slot: number; blocked_until: number }>(paths.paceFile);
  out.pacing = pace
    ? { blocked_for_s: Math.max(0, Math.round((pace.blocked_until - now) / 1000)) }
    : { blocked_for_s: 0 };
  return out;
}

export async function me(client: SoundCloudClient) {
  const u = await client.me();
  return { ...userSummary(u), plan: u.plan ?? null, playlists: u.playlist_count ?? null, likes: u.public_favorites_count ?? null };
}

export async function tracks(client: SoundCloudClient, limit?: number) {
  return (await client.myTracks({ limit })).map(trackStats);
}

export async function followers(client: SoundCloudClient, limit?: number) {
  return (await client.followers({ limit })).map(userSummary);
}

export async function followings(client: SoundCloudClient, limit?: number) {
  return (await client.followings({ limit })).map(userSummary);
}

export async function comments(client: SoundCloudClient, track: string, limit?: number) {
  return (await client.comments(track, { limit })).map((c: Comment) => ({
    urn: c.urn ?? null,
    body: c.body,
    created_at: c.created_at ?? null,
    timestamp_ms: c.timestamp ?? null,
    user: c.user ? { urn: c.user.urn, username: c.user.username } : null,
  }));
}

export async function search(client: SoundCloudClient, kind: SearchKind, q: string, limit?: number) {
  const items = await client.search(kind, q, { limit });
  if (kind === 'users') return items.map((u) => userSummary(u as User));
  if (kind === 'tracks') return items.map((t) => ({ ...trackStats(t as Track), artist: (t as Track).user?.username ?? null }));
  return items.map((p) => {
    const pl = p as Playlist;
    return { urn: pl.urn, title: pl.title, url: pl.permalink_url ?? null, tracks: pl.track_count ?? null, likes: pl.likes_count ?? null, owner: pl.user?.username ?? null };
  });
}

export async function resolve(client: SoundCloudClient, url: string) {
  return client.resolve(url);
}
