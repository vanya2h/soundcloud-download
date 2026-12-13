import { z } from 'zod';
import { TOKEN_URL, type AppCredentials, type Paths } from './config.js';
import { readJson, withFileLock, writeJsonAtomic } from './fsutil.js';

export type FetchLike = typeof fetch;

const TokenResponse = z.object({
  access_token: z.string(),
  token_type: z.string().optional(),
  expires_in: z.number().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().nullable().optional(),
});
export type TokenResponse = z.infer<typeof TokenResponse>;

export interface UserTokens {
  access_token: string;
  refresh_token: string;
  /** epoch ms */
  expires_at: number;
  scope?: string | null;
  obtained_at: number;
}

export interface AppToken {
  access_token: string;
  expires_at: number;
  obtained_at: number;
}

export interface TokenFile {
  user?: UserTokens;
  app?: AppToken;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Default lifetime if the server omits expires_in (SoundCloud access tokens last ~1h). */
const DEFAULT_TTL_S = 3600;

export interface TokenStoreOptions {
  paths: Paths;
  credentials: () => AppCredentials;
  fetch?: FetchLike;
  now?: () => number;
  /** Treat tokens as expired this long before their real expiry. */
  skewMs?: number;
  lockTimeoutMs?: number;
}

/**
 * Token store backed by tokens.json (mode 600).
 *
 * Refresh tokens are single-use, so every refresh happens under a cross-process
 * file lock, and the file is re-read after acquiring it: if another process
 * already refreshed, its result is used instead of spending the refresh token twice.
 */
export class TokenStore {
  private readonly paths: Paths;
  private readonly credentials: () => AppCredentials;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly skewMs: number;
  private readonly lockTimeoutMs: number;

  constructor(opts: TokenStoreOptions) {
    this.paths = opts.paths;
    this.credentials = opts.credentials;
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.skewMs = opts.skewMs ?? 60_000;
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 60_000;
  }

  async read(): Promise<TokenFile> {
    return (await readJson<TokenFile>(this.paths.tokensFile)) ?? {};
  }

  private fresh(t: { expires_at: number } | undefined): boolean {
    return !!t && t.expires_at - this.skewMs > this.now();
  }

  private lock<T>(fn: () => Promise<T>): Promise<T> {
    return withFileLock(this.paths.tokensFile, fn, { timeoutMs: this.lockTimeoutMs });
  }

  /** Persist tokens from an authorization_code exchange. */
  async saveUserTokens(resp: TokenResponse): Promise<UserTokens> {
    return this.lock(async () => {
      const file = await this.read();
      const user = this.toUserTokens(resp);
      await writeJsonAtomic(this.paths.tokensFile, { ...file, user });
      return user;
    });
  }

  async hasUser(): Promise<boolean> {
    return !!(await this.read()).user;
  }

  /** A valid user access token, refreshing (once, across processes) if needed. */
  async getUserAccessToken(): Promise<string> {
    const file = await this.read();
    if (!file.user) throw new AuthError('Not logged in. Run: sc-agents login');
    if (this.fresh(file.user)) return file.user.access_token;
    return this.refreshUser(file.user.access_token);
  }

  /**
   * Refresh the user token unless someone else already replaced `staleAccessToken`.
   * Used after expiry and after a 401.
   */
  async refreshUser(staleAccessToken?: string): Promise<string> {
    return this.lock(async () => {
      const file = await this.read();
      const user = file.user;
      if (!user) throw new AuthError('Not logged in. Run: sc-agents login');
      if (user.access_token !== staleAccessToken && this.fresh(user)) return user.access_token;

      const { clientId, clientSecret } = this.credentials();
      const resp = await this.tokenRequest({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: user.refresh_token,
      });
      const next = this.toUserTokens(resp, user.refresh_token);
      await writeJsonAtomic(this.paths.tokensFile, { ...file, user: next });
      return next.access_token;
    });
  }

  /**
   * Client-credentials token, cached in tokens.json. SoundCloud caps these at
   * 50 per 12h per app, so a new one is only requested when the cached one expires.
   */
  async getAppAccessToken(): Promise<string> {
    const file = await this.read();
    if (this.fresh(file.app)) return file.app!.access_token;
    return this.lock(async () => {
      const cur = await this.read();
      if (this.fresh(cur.app)) return cur.app!.access_token;
      const { clientId, clientSecret } = this.credentials();
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      const resp = await this.tokenRequest({ grant_type: 'client_credentials' }, { Authorization: `Basic ${basic}` });
      const now = this.now();
      const app: AppToken = {
        access_token: resp.access_token,
        expires_at: now + (resp.expires_in ?? DEFAULT_TTL_S) * 1000,
        obtained_at: now,
      };
      await writeJsonAtomic(this.paths.tokensFile, { ...cur, app });
      return app.access_token;
    });
  }

  /** Drop the cached app token (e.g. after a 401). */
  async invalidateApp(staleAccessToken: string): Promise<void> {
    await this.lock(async () => {
      const cur = await this.read();
      if (cur.app?.access_token === staleAccessToken) {
        const { app: _drop, ...rest } = cur;
        await writeJsonAtomic(this.paths.tokensFile, rest);
      }
    });
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<UserTokens> {
    const { clientId, clientSecret, redirectUri } = this.credentials();
    const resp = await this.tokenRequest({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      code,
    });
    return this.saveUserTokens(resp);
  }

  private toUserTokens(resp: TokenResponse, previousRefresh?: string): UserTokens {
    const refresh = resp.refresh_token ?? previousRefresh;
    if (!refresh) throw new AuthError('Token response had no refresh_token');
    const now = this.now();
    return {
      access_token: resp.access_token,
      refresh_token: refresh,
      expires_at: now + (resp.expires_in ?? DEFAULT_TTL_S) * 1000,
      scope: resp.scope ?? null,
      obtained_at: now,
    };
  }

  private async tokenRequest(body: Record<string, string>, headers: Record<string, string> = {}): Promise<TokenResponse> {
    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json; charset=utf-8',
        ...headers,
      },
      body: new URLSearchParams(body).toString(),
      // Bounded so a hung request cannot hold the refresh lock indefinitely.
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      // Only surface the OAuth error code, never request or response secrets.
      let code = '';
      try {
        const j = (await res.json()) as { error?: string };
        if (typeof j.error === 'string') code = ` (${j.error})`;
      } catch {
        /* ignore */
      }
      const hint = body.grant_type === 'refresh_token' && (res.status === 400 || res.status === 401) ? ' Run: sc-agents login' : '';
      throw new AuthError(`Token request (${body.grant_type}) failed: HTTP ${res.status}${code}.${hint}`);
    }
    return TokenResponse.parse(await res.json());
  }
}
