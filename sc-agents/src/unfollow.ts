import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SoundCloudClient } from './client.js';
import { ensureDir, sleep as realSleep, writeJsonAtomic } from './fsutil.js';
import { ApiError } from './http.js';
import { AuthError } from './tokens.js';

/**
 * Gated bulk unfollow from a curator plan (CSV). Dry-run unless `apply` is set.
 *
 * Flow: parse plan → resolve links to URNs (GET /resolve) → fetch every current
 * following (GET /me/followings) → on apply, write a backup of that list → unfollow
 * planned users that are still followed, in chunks with a pause between them,
 * up to a rolling-24h cap counted from the log. Every action is appended to a JSONL log,
 * and a later run skips URNs the log already records as unfollowed.
 */

export const DEFAULTS = {
  chunkSize: 50,
  pauseMs: 180_000,
  dailyCap: 150,
  maxConsecutiveFailures: 5,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_URN_RE = /^soundcloud:users:\d+$/;

// ---------------------------------------------------------------- CSV

/** Minimal RFC 4180 parser: quoted fields, "" escapes, commas/newlines inside quotes, CRLF, BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (quoted) throw new Error('CSV: unterminated quoted field');
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim() !== ''));
}

export interface PlanRow {
  /** 1-based line of the row in the CSV, counting the header as row 1. */
  row: number;
  username: string | null;
  link: string | null;
  urn: string | null;
  reason: string | null;
}

export function parsePlan(text: string): PlanRow[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) throw new Error('Plan CSV is empty');
  const cols = header.map((h) => h.trim().toLowerCase());
  const idx = (name: string) => cols.indexOf(name);
  const [iUser, iLink, iUrn, iReason] = [idx('username'), idx('link'), idx('urn'), idx('reason')];
  if (iLink < 0 && iUrn < 0) throw new Error('Plan CSV needs a "link" or "urn" column');
  const get = (r: string[], i: number) => (i >= 0 && r[i]?.trim() ? r[i].trim() : null);
  return rows.map((r, n) => ({ row: n + 2, username: get(r, iUser), link: get(r, iLink), urn: get(r, iUrn), reason: get(r, iReason) }));
}

/** Accepts `soundcloud:users:N` or a bare numeric id. */
export function normaliseUserUrn(v: string): string | null {
  if (USER_URN_RE.test(v)) return v;
  if (/^\d+$/.test(v)) return `soundcloud:users:${v}`;
  return null;
}

export function normaliseLink(v: string): string {
  const s = v.trim();
  return /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, '')}`;
}

// ---------------------------------------------------------------- log

export type Action = 'resolved' | 'unfollowed' | 'dry_run' | 'skipped' | 'failed';
export type SkipReason = 'not_following' | 'already_unfollowed' | 'unresolved' | 'no_link_or_urn' | 'duplicate';

export interface LogEntry {
  timestamp: string;
  run_id: string;
  mode: 'apply' | 'dry_run';
  action: Action;
  reason: SkipReason | null;
  urn: string | null;
  username: string | null;
  link: string | null;
  http_status: number | null;
  error: string | null;
}

export async function readLog(path: string): Promise<LogEntry[]> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: LogEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as LogEntry);
    } catch {
      /* torn last line from a crash: ignore */
    }
  }
  return out;
}

// ---------------------------------------------------------------- run lock

/** One apply/dry-run per log at a time, so two runs cannot double-spend the daily cap. */
export async function acquireRunLock(logPath: string, label = 'unfollow'): Promise<() => Promise<void>> {
  const lockPath = `${logPath}.lock`;
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
      await fh.close();
      return async () => {
        try {
          const cur = JSON.parse(await fs.readFile(lockPath, 'utf8')) as { token?: string };
          if (cur.token === token) await fs.rm(lockPath, { force: true });
        } catch {
          /* gone */
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let pid: number | undefined;
      try {
        pid = (JSON.parse(await fs.readFile(lockPath, 'utf8')) as { pid?: number }).pid;
      } catch {
        /* unreadable */
      }
      if (pid !== undefined && pidAlive(pid)) throw new Error(`Another ${label} run (pid ${pid}) is using ${logPath}`);
      await fs.rm(lockPath, { force: true });
    }
  }
  throw new Error(`Could not lock ${logPath}`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---------------------------------------------------------------- run

export interface UnfollowOptions {
  planPath: string;
  apply: boolean;
  /** Default: `<plan dir>/<plan name>.unfollow-log.jsonl`. */
  logPath?: string;
  /** Default: the plan's directory. */
  backupDir?: string;
  chunkSize?: number;
  pauseMs?: number;
  dailyCap?: number;
  maxConsecutiveFailures?: number;
}

export interface UnfollowDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Progress lines (stderr in the CLI). */
  print?: (line: string) => void;
}

export type StopReason = 'daily_cap' | 'rate_limited' | 'auth' | 'too_many_failures';

export interface UnfollowSummary {
  mode: 'apply' | 'dry_run';
  plan: string;
  log: string;
  backup: string | null;
  rows: number;
  following_now: number;
  /** Planned users still followed and not yet unfollowed. */
  candidates: number;
  /** Unfollows left in the rolling 24h cap when the run started. */
  cap_remaining: number;
  unfollowed: number;
  would_unfollow: number;
  /** Candidates left for a later run (cap reached or stopped early). */
  deferred: number;
  failed: number;
  skipped_not_following: number;
  skipped_already_unfollowed: number;
  skipped_unresolved: number;
  skipped_other: number;
  stopped: StopReason | null;
  message: string | null;
}

export function defaultLogPath(planPath: string): string {
  const base = basename(planPath).replace(/\.csv$/i, '');
  return join(dirname(planPath), `${base}.unfollow-log.jsonl`);
}

function isAuthFailure(err: unknown): boolean {
  return err instanceof AuthError || (err instanceof ApiError && (err.status === 401 || err.status === 403));
}

function authMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 403)
    return 'SoundCloud refused the request (403 Forbidden). Check the account/app permissions; stopped without retrying.';
  return 'Not authorized (401 / no valid user token). Run: sc-agents login, then re-run; stopped without retrying.';
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runUnfollow(client: SoundCloudClient, opts: UnfollowOptions, deps: UnfollowDeps = {}): Promise<UnfollowSummary> {
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const print = deps.print ?? (() => {});
  const chunkSize = opts.chunkSize ?? DEFAULTS.chunkSize;
  const pauseMs = opts.pauseMs ?? DEFAULTS.pauseMs;
  const dailyCap = opts.dailyCap ?? DEFAULTS.dailyCap;
  const maxFails = opts.maxConsecutiveFailures ?? DEFAULTS.maxConsecutiveFailures;
  if (!(chunkSize >= 1)) throw new Error('chunk size must be >= 1');
  if (!(pauseMs >= 0)) throw new Error('pause must be >= 0');
  if (!(dailyCap >= 0)) throw new Error('daily cap must be >= 0');

  const mode = opts.apply ? 'apply' : 'dry_run';
  const logPath = opts.logPath ?? defaultLogPath(opts.planPath);
  const runId = `${new Date(now()).toISOString()}-${randomBytes(3).toString('hex')}`;
  const plan = parsePlan(await fs.readFile(opts.planPath, 'utf8'));

  const summary: UnfollowSummary = {
    mode,
    plan: opts.planPath,
    log: logPath,
    backup: null,
    rows: plan.length,
    following_now: 0,
    candidates: 0,
    cap_remaining: 0,
    unfollowed: 0,
    would_unfollow: 0,
    deferred: 0,
    failed: 0,
    skipped_not_following: 0,
    skipped_already_unfollowed: 0,
    skipped_unresolved: 0,
    skipped_other: 0,
    stopped: null,
    message: null,
  };

  await ensureDir(dirname(logPath));
  const release = await acquireRunLock(logPath);
  try {
    const history = await readLog(logPath);
    const log = async (e: Omit<LogEntry, 'timestamp' | 'run_id' | 'mode' | 'reason' | 'http_status' | 'error'> & Partial<Pick<LogEntry, 'reason' | 'http_status' | 'error'>>) => {
      const entry: LogEntry = {
        timestamp: new Date(now()).toISOString(),
        run_id: runId,
        mode,
        ...e,
        reason: e.reason ?? null,
        http_status: e.http_status ?? null,
        error: e.error ?? null,
      };
      await fs.appendFile(logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    };
    const stop = (reason: StopReason, message: string) => {
      summary.stopped = reason;
      summary.message = message;
      print(`STOP (${reason}): ${message}`);
      return summary;
    };

    const done = new Set(history.filter((e) => e.action === 'unfollowed' && e.urn).map((e) => e.urn!));
    const resolvedCache = new Map<string, string>();
    for (const e of history) if (e.action === 'resolved' && e.link && e.urn) resolvedCache.set(normaliseLink(e.link), e.urn);

    // 1. Resolve every row to a user URN.
    type Target = PlanRow & { urn: string; link: string | null };
    const targets: Target[] = [];
    const seen = new Set<string>();
    for (const row of plan) {
      const base = { username: row.username, link: row.link };
      let urn = row.urn ? normaliseUserUrn(row.urn) : null;
      if (row.urn && !urn && !row.link) {
        summary.skipped_unresolved++;
        await log({ ...base, action: 'skipped', reason: 'unresolved', urn: null, error: `invalid urn: ${row.urn}` });
        print(`row ${row.row}: invalid urn ${row.urn}, skipped`);
        continue;
      }
      if (!urn && row.link) {
        const link = normaliseLink(row.link);
        urn = resolvedCache.get(link) ?? null;
        if (!urn) {
          try {
            const r = (await client.resolve(link)) as { kind?: string; urn?: string };
            if (r.kind !== 'user' || !r.urn || !USER_URN_RE.test(r.urn)) throw new Error(`link does not resolve to a user (kind: ${r.kind ?? 'unknown'})`);
            urn = r.urn;
            resolvedCache.set(link, urn);
            await log({ ...base, action: 'resolved', urn });
          } catch (err) {
            if (isAuthFailure(err)) return stop('auth', authMessage(err));
            if (err instanceof ApiError && err.status === 429)
              return stop('rate_limited', 'Rate limited (429) while resolving links, retries exhausted. Re-run later to resume.');
            summary.skipped_unresolved++;
            await log({ ...base, action: 'skipped', reason: 'unresolved', urn: null, http_status: err instanceof ApiError ? err.status : null, error: errMsg(err) });
            print(`row ${row.row}: could not resolve ${row.link}: ${errMsg(err)}`);
            continue;
          }
        }
      }
      if (!urn) {
        summary.skipped_other++;
        await log({ ...base, action: 'skipped', reason: 'no_link_or_urn', urn: null });
        print(`row ${row.row}: no link or urn, skipped`);
        continue;
      }
      if (seen.has(urn)) {
        summary.skipped_other++;
        await log({ ...base, action: 'skipped', reason: 'duplicate', urn });
        continue;
      }
      seen.add(urn);
      targets.push({ ...row, urn });
    }

    // 2. Current followings (fully paginated): membership check, and the backup on apply.
    let followings: Array<Record<string, unknown>>;
    try {
      followings = await client.followingsRaw();
    } catch (err) {
      if (isAuthFailure(err)) return stop('auth', authMessage(err));
      if (err instanceof ApiError && err.status === 429)
        return stop('rate_limited', 'Rate limited (429) while listing followings, retries exhausted. Re-run later.');
      throw new Error(`Could not list current followings: ${errMsg(err)}`);
    }
    summary.following_now = followings.length;
    const following = new Set(followings.map((u) => u.urn).filter((u): u is string => typeof u === 'string'));

    if (opts.apply) {
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const backupPath = join(opts.backupDir ?? dirname(opts.planPath), `followings-backup-${stamp}.json`);
      try {
        await writeJsonAtomic(backupPath, { taken_at: new Date(now()).toISOString(), count: followings.length, followings });
        const check = JSON.parse(await fs.readFile(backupPath, 'utf8')) as { count?: number; followings?: unknown[] };
        if (check.count !== followings.length || check.followings?.length !== followings.length) throw new Error('backup verification failed');
      } catch (err) {
        throw new Error(`Aborting: could not write the followings backup to ${backupPath}: ${errMsg(err)}`);
      }
      summary.backup = backupPath;
      print(`backup: ${followings.length} followings → ${backupPath}`);
    }

    // 3. Choose who to unfollow.
    const candidates: Target[] = [];
    for (const t of targets) {
      const base = { username: t.username, link: t.link, urn: t.urn };
      if (done.has(t.urn)) {
        summary.skipped_already_unfollowed++;
        await log({ ...base, action: 'skipped', reason: 'already_unfollowed' });
      } else if (!following.has(t.urn)) {
        summary.skipped_not_following++;
        await log({ ...base, action: 'skipped', reason: 'not_following' });
        print(`skipped_not_following: ${t.username ?? t.urn}`);
      } else candidates.push(t);
    }
    summary.candidates = candidates.length;

    // Daily cap: rolling 24h window over `unfollowed` entries in this log.
    const since = now() - DAY_MS;
    const recent = history.filter((e) => e.action === 'unfollowed' && Date.parse(e.timestamp) > since).length;
    const capRemaining = Math.max(0, dailyCap - recent);
    summary.cap_remaining = capRemaining;
    const batch = candidates.slice(0, capRemaining);
    summary.deferred = candidates.length - batch.length;
    const capNote =
      summary.deferred > 0
        ? `${summary.deferred} candidate(s) left for a later run: daily cap ${dailyCap} per rolling 24h (${recent} used in the last 24h).`
        : null;

    // 4a. Dry-run: report only.
    if (!opts.apply) {
      for (let i = 0; i < batch.length; i++) {
        const t = batch[i];
        await log({ username: t.username, link: t.link, urn: t.urn, action: 'dry_run' });
        print(`[dry-run] would unfollow ${t.username ?? ''} ${t.urn} (chunk ${Math.floor(i / chunkSize) + 1})`);
      }
      summary.would_unfollow = batch.length;
      if (capNote) {
        summary.stopped = 'daily_cap';
        summary.message = capNote;
      }
      return summary;
    }

    // 4b. Apply, in chunks.
    let consecutiveFails = 0;
    for (let i = 0; i < batch.length; i++) {
      if (i > 0 && i % chunkSize === 0 && pauseMs > 0) {
        print(`chunk done (${i}/${batch.length}); pausing ${Math.round(pauseMs / 1000)}s`);
        await sleep(pauseMs);
      }
      const t = batch[i];
      const base = { username: t.username, link: t.link, urn: t.urn };
      try {
        await client.unfollow(t.urn);
        summary.unfollowed++;
        consecutiveFails = 0;
        await log({ ...base, action: 'unfollowed', http_status: 200 });
        print(`unfollowed ${t.username ?? ''} ${t.urn}`);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : null;
        await log({ ...base, action: 'failed', http_status: status, error: errMsg(err) });
        // This one and every later one are left for a later run when we stop here.
        const left = batch.length - i;
        if (isAuthFailure(err)) {
          summary.deferred += left;
          return stop('auth', authMessage(err));
        }
        if (status === 429) {
          summary.deferred += left;
          return stop('rate_limited', 'Rate limited (429) repeatedly; retries exhausted. Nothing is lost: re-run the same command later to resume.');
        }
        summary.failed++;
        print(`failed ${t.username ?? ''} ${t.urn}: ${errMsg(err)}`);
        if (++consecutiveFails >= maxFails) {
          summary.deferred += left - 1;
          return stop('too_many_failures', `${consecutiveFails} unfollows failed in a row; stopped. Check the log: ${logPath}`);
        }
      }
    }
    if (capNote) {
      summary.stopped = 'daily_cap';
      summary.message = capNote;
      print(capNote);
    }
    return summary;
  } finally {
    await release();
  }
}
