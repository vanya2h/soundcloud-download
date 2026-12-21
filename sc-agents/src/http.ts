import { API_BASE, type Paths } from './config.js';
import { readJson, sleep as realSleep, withFileLock, writeJsonAtomic } from './fsutil.js';
import { AuthError, type FetchLike, type TokenStore } from './tokens.js';

export type AuthMode = 'user' | 'app' | 'any';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface Pacer {
  /** Resolve when this process may send its next request. */
  wait(): Promise<void>;
  /** Tell every process to hold off until `untilMs` (e.g. after a 429). */
  block(untilMs: number): Promise<void>;
}

interface PaceState {
  next_slot: number;
  blocked_until: number;
}

/**
 * Cross-process pacer. The app's ~100 req/min budget is shared by every agent,
 * so request slots are reserved in a shared file under a short lock:
 * each caller takes the next free slot and sleeps until it.
 */
export class FilePacer implements Pacer {
  constructor(
    private readonly file: string,
    private readonly intervalMs = 1000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  async wait(): Promise<void> {
    const slot = await withFileLock(this.file, async () => {
      const s = (await readJson<PaceState>(this.file)) ?? { next_slot: 0, blocked_until: 0 };
      const now = this.now();
      const mine = Math.max(now, s.next_slot, s.blocked_until);
      await writeJsonAtomic(this.file, { ...s, next_slot: mine + this.intervalMs });
      return mine;
    });
    const delay = slot - this.now();
    if (delay > 0) await this.sleep(delay);
  }

  async block(untilMs: number): Promise<void> {
    await withFileLock(this.file, async () => {
      const s = (await readJson<PaceState>(this.file)) ?? { next_slot: 0, blocked_until: 0 };
      await writeJsonAtomic(this.file, { ...s, blocked_until: Math.max(s.blocked_until, untilMs) });
    });
  }
}

/** In-process pacer, for tests or single-process use. */
export class MemoryPacer implements Pacer {
  private nextSlot = 0;
  private blockedUntil = 0;
  constructor(
    private readonly intervalMs = 1000,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}
  async wait(): Promise<void> {
    const now = this.now();
    const mine = Math.max(now, this.nextSlot, this.blockedUntil);
    this.nextSlot = mine + this.intervalMs;
    if (mine > now) await this.sleep(mine - now);
  }
  async block(untilMs: number): Promise<void> {
    this.blockedUntil = Math.max(this.blockedUntil, untilMs);
  }
}

export interface RateLimitSnapshot {
  at: number;
  status: number;
  headers: Record<string, string>;
}

export interface HttpOptions {
  tokens: TokenStore;
  pacer: Pacer;
  paths?: Paths;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  auth?: AuthMode;
}

/** Parse Retry-After (seconds or HTTP date) into ms. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

export class HttpClient {
  private readonly tokens: TokenStore;
  private readonly pacer: Pacer;
  private readonly paths?: Paths;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly requestTimeoutMs: number;
  lastRateLimit?: RateLimitSnapshot;

  constructor(opts: HttpOptions) {
    this.tokens = opts.tokens;
    this.pacer = opts.pacer;
    this.paths = opts.paths;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
    this.maxRetries = opts.maxRetries ?? 5;
    this.baseBackoffMs = opts.baseBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
  }

  buildUrl(pathOrUrl: string, query?: RequestOptions['query']): string {
    const url = new URL(pathOrUrl, API_BASE);
    if (url.origin !== API_BASE) throw new Error(`Refusing non-official API host: ${url.origin}`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  private async token(auth: AuthMode): Promise<{ token: string; kind: 'user' | 'app' }> {
    if (auth === 'user') return { token: await this.tokens.getUserAccessToken(), kind: 'user' };
    if (auth === 'app') return { token: await this.tokens.getAppAccessToken(), kind: 'app' };
    if (await this.tokens.hasUser()) {
      try {
        return { token: await this.tokens.getUserAccessToken(), kind: 'user' };
      } catch (err) {
        if (!(err instanceof AuthError)) throw err;
      }
    }
    return { token: await this.tokens.getAppAccessToken(), kind: 'app' };
  }

  private backoff(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
    return exp / 2 + Math.random() * (exp / 2);
  }

  private async recordRateLimit(res: Response): Promise<void> {
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (/^x-ratelimit|^ratelimit|^retry-after$/i.test(k)) headers[k.toLowerCase()] = v;
    });
    if (!Object.keys(headers).length && res.status !== 429) return;
    this.lastRateLimit = { at: this.now(), status: res.status, headers };
    if (this.paths) {
      try {
        await writeJsonAtomic(this.paths.rateLimitFile, this.lastRateLimit);
      } catch {
        /* best effort */
      }
    }
  }

  /** GET a JSON resource from the official API with pacing, retry/backoff and token refresh. */
  async get<T = unknown>(pathOrUrl: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>('GET', pathOrUrl, opts);
  }

  /**
   * DELETE a resource on the official API, with the same pacing, retry/backoff and refresh as GET
   * (DELETE is idempotent, so retrying it is safe). Resolves to the JSON body, or null when empty.
   */
  async del<T = unknown>(pathOrUrl: string, opts: RequestOptions = {}): Promise<T | null> {
    return this.request<T | null>('DELETE', pathOrUrl, opts);
  }

  /**
   * POST to a resource on the official API, with the same pacing, retry/backoff and refresh as GET.
   * Only used for follow, which is idempotent (following someone you already follow is a no-op),
   * so retrying it is safe. Resolves to the JSON body, or null when empty.
   */
  async post<T = unknown>(pathOrUrl: string, opts: RequestOptions = {}): Promise<T | null> {
    return this.request<T | null>('POST', pathOrUrl, opts);
  }

  private async request<T>(method: 'GET' | 'DELETE' | 'POST', pathOrUrl: string, opts: RequestOptions): Promise<T> {
    let url = this.buildUrl(pathOrUrl, opts.query);
    const auth = opts.auth ?? 'any';
    let refreshed = false;
    let redirects = 0;

    for (let attempt = 0; ; attempt++) {
      const { token, kind } = await this.token(auth);
      await this.pacer.wait();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: { Authorization: `OAuth ${token}`, Accept: 'application/json; charset=utf-8' },
          redirect: 'manual',
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (err) {
        if (attempt >= this.maxRetries) throw err;
        await this.sleep(this.backoff(attempt));
        continue;
      }
      await this.recordRateLimit(res);

      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        // e.g. /resolve answers 302. Never follow a redirect for a write. Follow only to the official API so the token never leaves it.
        if (method !== 'GET') throw new ApiError(res.status, `${method} ${new URL(url).pathname} answered a redirect; not following it`);
        if (++redirects > 5) throw new ApiError(res.status, 'Too many redirects');
        url = this.buildUrl(res.headers.get('location')!);
        attempt--;
        continue;
      }
      if (res.ok) {
        if (method === 'GET') return (await res.json()) as T;
        const text = await safeText(res, Infinity);
        if (!text.trim()) return null as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          return null as T;
        }
      }

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        if (kind === 'user') await this.tokens.refreshUser(token);
        else await this.tokens.invalidateApp(token);
        attempt--;
        continue;
      }
      if (res.status === 429) {
        if (attempt >= this.maxRetries) throw new ApiError(429, 'Rate limited (429); retries exhausted');
        const wait = parseRetryAfter(res.headers.get('retry-after'), this.now()) ?? this.backoff(attempt);
        await this.pacer.block(this.now() + wait);
        continue;
      }
      if (res.status >= 500 && attempt < this.maxRetries) {
        await this.sleep(this.backoff(attempt));
        continue;
      }
      throw new ApiError(res.status, `${method} ${new URL(url).pathname} failed: HTTP ${res.status} ${await safeText(res)}`);
    }
  }

  /**
   * Iterate a linked_partitioning collection, following next_href until
   * exhausted or `max` items have been yielded.
   */
  async *paginate<T>(path: string, opts: RequestOptions & { max?: number; pageSize?: number } = {}): AsyncGenerator<T> {
    const { max = Infinity, pageSize = 50, ...rest } = opts;
    let next: string | undefined = this.buildUrl(path, { ...rest.query, linked_partitioning: true, limit: Math.min(pageSize, 200) });
    let count = 0;
    while (next) {
      const page: { collection?: T[]; next_href?: string | null } = await this.get(next, { auth: rest.auth });
      for (const item of page.collection ?? []) {
        if (count >= max) return;
        yield item;
        count++;
      }
      if (count >= max) return;
      next = page.next_href ?? undefined;
    }
  }

  async collect<T>(path: string, opts: RequestOptions & { max?: number; pageSize?: number } = {}): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this.paginate<T>(path, opts)) out.push(item);
    return out;
  }
}

async function safeText(res: Response, max = 300): Promise<string> {
  try {
    return (await res.text()).slice(0, max);
  } catch {
    return '';
  }
}
