import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SoundCloudClient } from './client.js';
import { ensureDir, sleep as realSleep, writeJsonAtomic } from './fsutil.js';
import { ApiError } from './http.js';
import { AuthError } from './tokens.js';
import { acquireRunLock, DEFAULTS, normaliseLink, normaliseUserUrn, parsePlan, readLog, type PlanRow } from './unfollow.js';

/**
 * Gated bulk follow (re-follow) from a plan CSV. Dry-run unless `apply` is set.
 * Mirrors the unfollow command; it exists to restore accounts that were unfollowed by mistake.
 *
 * Flow: parse plan → resolve links to URNs (GET /resolve) → fetch every current
 * following (GET /me/followings) → on apply, write a backup of that list → follow
 * planned users that are not followed yet, in chunks with a pause between them,
 * up to a rolling-24h cap counted from the log. Every action is appended to a JSONL log,
 * and a later run skips URNs the log already records as followed.
 *
 * Scope: follows only. Nothing here touches likes, reposts, playlists, comments or messages.
 */

export { DEFAULTS };

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_URN_RE = /^soundcloud:users:\d+$/;

// ---------------------------------------------------------------- log

export type FollowAction = 'resolved' | 'followed' | 'dry_run' | 'skipped' | 'failed';
export type FollowSkipReason = 'already_following' | 'already_followed' | 'unresolved' | 'no_link_or_urn' | 'duplicate';

export interface FollowLogEntry {
  timestamp: string;
  run_id: string;
  mode: 'apply' | 'dry_run';
  action: FollowAction;
  reason: FollowSkipReason | null;
  urn: string | null;
  username: string | null;
  link: string | null;
  http_status: number | null;
  error: string | null;
}

export async function readFollowLog(path: string): Promise<FollowLogEntry[]> {
  return (await readLog(path)) as unknown as FollowLogEntry[];
}

// ---------------------------------------------------------------- run

export interface FollowOptions {
  planPath: string;
  apply: boolean;
  /** Default: `<plan dir>/<plan name>.follow-log.jsonl`. */
  logPath?: string;
  /** Default: the plan's directory. */
  backupDir?: string;
  chunkSize?: number;
  pauseMs?: number;
  dailyCap?: number;
  maxConsecutiveFailures?: number;
}

export interface FollowDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Progress lines (stderr in the CLI). */
  print?: (line: string) => void;
}

export type FollowStopReason = 'daily_cap' | 'rate_limited' | 'auth' | 'too_many_failures';

export interface FollowSummary {
  mode: 'apply' | 'dry_run';
  plan: string;
  log: string;
  backup: string | null;
  rows: number;
  following_now: number;
  /** Planned users not followed yet and not already followed by an earlier run. */
  candidates: number;
  /** Follows left in the rolling 24h cap when the run started. */
  cap_remaining: number;
  followed: number;
  would_follow: number;
  /** Candidates left for a later run (cap reached or stopped early). */
  deferred: number;
  failed: number;
  /** Planned users SoundCloud already lists as followed (no POST sent). */
  skipped_already_following: number;
  /** Planned users an earlier run of this log already followed. */
  skipped_already_followed: number;
  skipped_unresolved: number;
  skipped_other: number;
  stopped: FollowStopReason | null;
  message: string | null;
}

export function defaultFollowLogPath(planPath: string): string {
  const base = basename(planPath).replace(/\.csv$/i, '');
  return join(dirname(planPath), `${base}.follow-log.jsonl`);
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

export async function runFollow(client: SoundCloudClient, opts: FollowOptions, deps: FollowDeps = {}): Promise<FollowSummary> {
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
  const logPath = opts.logPath ?? defaultFollowLogPath(opts.planPath);
  const runId = `${new Date(now()).toISOString()}-${randomBytes(3).toString('hex')}`;
  const plan = parsePlan(await fs.readFile(opts.planPath, 'utf8'));

  const summary: FollowSummary = {
    mode,
    plan: opts.planPath,
    log: logPath,
    backup: null,
    rows: plan.length,
    following_now: 0,
    candidates: 0,
    cap_remaining: 0,
    followed: 0,
    would_follow: 0,
    deferred: 0,
    failed: 0,
    skipped_already_following: 0,
    skipped_already_followed: 0,
    skipped_unresolved: 0,
    skipped_other: 0,
    stopped: null,
    message: null,
  };

  await ensureDir(dirname(logPath));
  const release = await acquireRunLock(logPath, 'follow');
  try {
    const history = await readFollowLog(logPath);
    const log = async (
      e: Omit<FollowLogEntry, 'timestamp' | 'run_id' | 'mode' | 'reason' | 'http_status' | 'error'> &
        Partial<Pick<FollowLogEntry, 'reason' | 'http_status' | 'error'>>,
    ) => {
      const entry: FollowLogEntry = {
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
    const stop = (reason: FollowStopReason, message: string) => {
      summary.stopped = reason;
      summary.message = message;
      print(`STOP (${reason}): ${message}`);
      return summary;
    };

    const done = new Set(history.filter((e) => e.action === 'followed' && e.urn).map((e) => e.urn!));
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
      // Unlike unfollow, a link is resolved even when the row also has a urn, so a wrong
      // urn/link pair is caught before anyone is followed.
      if (row.link) {
        const link = normaliseLink(row.link);
        let resolved = resolvedCache.get(link) ?? null;
        if (!resolved) {
          try {
            const r = (await client.resolve(link)) as { kind?: string; urn?: string };
            if (r.kind !== 'user' || !r.urn || !USER_URN_RE.test(r.urn)) throw new Error(`link does not resolve to a user (kind: ${r.kind ?? 'unknown'})`);
            resolved = r.urn;
            resolvedCache.set(link, resolved);
            await log({ ...base, action: 'resolved', urn: resolved });
          } catch (err) {
            if (isAuthFailure(err)) return stop('auth', authMessage(err));
            if (err instanceof ApiError && err.status === 429)
              return stop('rate_limited', 'Rate limited (429) while resolving links, retries exhausted. Re-run later to resume.');
            if (urn) {
              // The urn alone identifies the user (e.g. the permalink changed): keep it, but say so.
              print(`row ${row.row}: could not resolve ${row.link} (${errMsg(err)}); using urn ${urn}`);
            } else {
              summary.skipped_unresolved++;
              await log({ ...base, action: 'skipped', reason: 'unresolved', urn: null, http_status: err instanceof ApiError ? err.status : null, error: errMsg(err) });
              print(`row ${row.row}: could not resolve ${row.link}: ${errMsg(err)}`);
              continue;
            }
          }
        }
        if (resolved && urn && resolved !== urn) {
          summary.skipped_unresolved++;
          await log({ ...base, action: 'skipped', reason: 'unresolved', urn, error: `link resolves to ${resolved}, not ${urn}` });
          print(`row ${row.row}: ${row.link} resolves to ${resolved}, but the plan says ${urn}; skipped`);
          continue;
        }
        urn ??= resolved;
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

    // 3. Choose who to follow.
    const candidates: Target[] = [];
    for (const t of targets) {
      const base = { username: t.username, link: t.link, urn: t.urn };
      if (done.has(t.urn)) {
        summary.skipped_already_followed++;
        await log({ ...base, action: 'skipped', reason: 'already_followed' });
        print(`already-followed (earlier run): ${t.username ?? ''} ${t.urn}`);
      } else if (following.has(t.urn)) {
        summary.skipped_already_following++;
        await log({ ...base, action: 'skipped', reason: 'already_following' });
        print(`already-followed: ${t.username ?? ''} ${t.urn}`);
      } else candidates.push(t);
    }
    summary.candidates = candidates.length;

    // Daily cap: rolling 24h window over `followed` entries in this log.
    const since = now() - DAY_MS;
    const recent = history.filter((e) => e.action === 'followed' && Date.parse(e.timestamp) > since).length;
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
        print(`[dry-run] would follow ${t.username ?? ''} ${t.urn} (chunk ${Math.floor(i / chunkSize) + 1})`);
      }
      summary.would_follow = batch.length;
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
        await client.follow(t.urn);
        summary.followed++;
        consecutiveFails = 0;
        await log({ ...base, action: 'followed', http_status: 200 });
        print(`followed ${t.username ?? ''} ${t.urn}`);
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
          return stop('too_many_failures', `${consecutiveFails} follows failed in a row; stopped. Check the log: ${logPath}`);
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
