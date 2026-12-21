import { defaultPaths, loadCredentials, type Paths } from './config.js';
import { FilePacer, HttpClient, type HttpOptions, type Pacer } from './http.js';
import { Comment, Playlist, Track, User } from './models.js';
import { TokenStore, type FetchLike } from './tokens.js';

export interface ListOptions {
  /** Max items to return across pages. */
  limit?: number;
}

export type SearchKind = 'users' | 'tracks' | 'playlists';

const URN_RE = /^soundcloud:(tracks|users|playlists):\d+$/;

/**
 * SoundCloud client over the official API (api.soundcloud.com).
 * Every agent, CLI command and MCP tool goes through this. It is read-only
 * apart from `unfollow` and `follow`, which only the gated CLI commands call.
 */
export class SoundCloudClient {
  constructor(
    readonly http: HttpClient,
    readonly tokens: TokenStore,
    readonly paths: Paths,
  ) {}

  static create(
    opts: {
      paths?: Paths;
      fetch?: FetchLike;
      pacer?: Pacer;
      intervalMs?: number;
      /** Retry/backoff tuning and injectable clock/sleep (tests, or the unfollow command's --max-retries). */
      http?: Pick<HttpOptions, 'maxRetries' | 'baseBackoffMs' | 'maxBackoffMs' | 'sleep' | 'now'>;
    } = {},
  ): SoundCloudClient {
    const paths = opts.paths ?? defaultPaths();
    let creds: ReturnType<typeof loadCredentials> | undefined;
    const credentials = () => (creds ??= loadCredentials(paths));
    const tokens = new TokenStore({ paths, credentials, fetch: opts.fetch });
    const pacer = opts.pacer ?? new FilePacer(paths.paceFile, opts.intervalMs ?? Number(process.env.SC_AGENTS_INTERVAL_MS ?? 1000));
    const http = new HttpClient({ ...opts.http, tokens, pacer, paths, fetch: opts.fetch });
    return new SoundCloudClient(http, tokens, paths);
  }

  async me(): Promise<User> {
    return User.parse(await this.http.get('/me', { auth: 'user' }));
  }

  async myTracks(opts: ListOptions = {}): Promise<Track[]> {
    const items = await this.http.collect('/me/tracks', { auth: 'user', max: opts.limit });
    return items.map((t) => Track.parse(t));
  }

  async followers(opts: ListOptions = {}): Promise<User[]> {
    const items = await this.http.collect('/me/followers', { auth: 'user', max: opts.limit });
    return items.map((u) => User.parse(u));
  }

  async followings(opts: ListOptions = {}): Promise<User[]> {
    const items = await this.http.collect('/me/followings', { auth: 'user', max: opts.limit });
    return items.map((u) => User.parse(u));
  }

  /** Every user you follow, unparsed (all fields kept), fully paginated. Used for the pre-unfollow backup. */
  async followingsRaw(): Promise<Array<Record<string, unknown>>> {
    return this.http.collect('/me/followings', { auth: 'user', pageSize: 200 });
  }

  /**
   * The client's only write: stop following a user. CLI-only (the `unfollow` command,
   * dry-run by default); deliberately not exposed as an MCP tool.
   */
  async unfollow(userUrn: string): Promise<void> {
    if (!/^soundcloud:users:\d+$/.test(userUrn)) throw new Error(`Not a user URN: ${userUrn}`);
    await this.http.del(`/me/followings/${userUrn}`, { auth: 'user' });
  }

  /**
   * Follow a user. CLI-only (the `follow` command, dry-run by default, used to restore
   * accounts unfollowed by mistake); deliberately not exposed as an MCP tool.
   */
  async follow(userUrn: string): Promise<void> {
    if (!/^soundcloud:users:\d+$/.test(userUrn)) throw new Error(`Not a user URN: ${userUrn}`);
    await this.http.post(`/me/followings/${userUrn}`, { auth: 'user' });
  }

  /** Accepts a track URN, a numeric id, or a soundcloud.com URL. */
  async trackUrn(ref: string): Promise<string> {
    const s = ref.trim();
    if (URN_RE.test(s)) {
      if (!s.startsWith('soundcloud:tracks:')) throw new Error(`Not a track URN: ${s}`);
      return s;
    }
    if (/^\d+$/.test(s)) return `soundcloud:tracks:${s}`;
    if (/^https?:\/\//.test(s)) {
      const r = (await this.resolve(s)) as { kind?: string; urn?: string };
      if (r.kind !== 'track' || !r.urn) throw new Error(`URL does not resolve to a track: ${s}`);
      return r.urn;
    }
    throw new Error(`Unrecognised track reference: ${s}`);
  }

  async comments(trackRef: string, opts: ListOptions = {}): Promise<Comment[]> {
    const urn = await this.trackUrn(trackRef);
    const items = await this.http.collect(`/tracks/${urn}/comments`, { max: opts.limit });
    return items.map((c) => Comment.parse(c));
  }

  async search(kind: SearchKind, q: string, opts: ListOptions = {}): Promise<Array<User | Track | Playlist>> {
    const schema = kind === 'users' ? User : kind === 'tracks' ? Track : Playlist;
    const query: Record<string, string> = { q };
    if (kind === 'playlists') query.show_tracks = 'false';
    const items = await this.http.collect(`/${kind}`, { query, max: opts.limit ?? 20, pageSize: Math.min(opts.limit ?? 20, 50) });
    return items.map((i) => schema.parse(i));
  }

  /** Resolve a soundcloud.com URL to its API resource. */
  async resolve(url: string): Promise<Record<string, unknown>> {
    return this.http.get('/resolve', { query: { url } });
  }
}
