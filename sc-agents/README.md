# sc-agents

Read access to the **official SoundCloud API** (`api.soundcloud.com`) for V2H's agents. Everything goes through one shared client, which a CLI and a local MCP server both use.

- Official API only. It never calls `api-v2` or uses scraped `client_id`s. The HTTP layer refuses any other host.
- **Read-only, with two gated exceptions.** The only writes are the CLI `unfollow` command (see [Unfollow](#unfollow-gated-write)) and the CLI `follow` command (see [Follow](#follow-gated-re-follow)), both dry-runs unless you pass `--apply`. There is no comment, like, repost, playlist or track update, and the MCP server exposes no write tool.
- Every agent shares one app budget (about 100 req/min). Requests are paced at **1 req/s across all processes** through a shared slot file. On a 429 it honours `Retry-After` and pauses every process. It records `X-Ratelimit-*` headers.

## Where secrets live

| File | What | Notes |
|---|---|---|
| `~/.config/v2h-soundcloud/.env` | `SOUNDCLOUD_CLIENT_ID`, `SOUNDCLOUD_CLIENT_SECRET`, `SOUNDCLOUD_REDIRECT_URI` | You create it. It is read at runtime and never printed or logged. Keep it `chmod 600`. |
| `~/.config/v2h-soundcloud/tokens.json` | User access/refresh token and the cached client-credentials token | Written atomically (temp file, fsync, rename), mode 600 |
| `~/.config/v2h-soundcloud/tokens.json.lock` | Short-lived cross-process lock | Removed automatically. A stale lock is broken |
| `~/.config/v2h-soundcloud/pace.json` | Shared request-slot / 429 back-off state | Not secret |
| `~/.config/v2h-soundcloud/ratelimit.json` | Last observed rate-limit headers | Not secret |

To use a different directory, set `SC_AGENTS_CONFIG_DIR` (the tests do this).

`SOUNDCLOUD_REDIRECT_URI` must be exactly `http://127.0.0.1:8765/`. That is the URI registered on the app, and the browser extension uses the same app.

## Setup

```bash
pnpm install          # also builds sc-agents/dist via the package's prepare script
# or: pnpm --filter @soundcloud-dl/sc-agents build
```

Requires Node ≥ 22.12.

## Login (once, needs a human)

```bash
node sc-agents/dist/cli.js login
```

This opens `https://secure.soundcloud.com/authorize` in your browser (authorization code + PKCE S256 + `state`) and waits on `127.0.0.1:8765` for the redirect. Click **Allow**, and the tokens go into `tokens.json`. If the browser does not open, add `--print-url`; that prints the authorize URL, which contains the public client id. Port 8765 is shared with the extension's login, so close that first if the port is busy.

After that:

- Access tokens (about 1h) refresh automatically. Refresh tokens are **single-use**, so a refresh only happens under the file lock. Each process re-reads the store after taking the lock, which means only one process spends a given refresh token and the rest pick up its result.
- If a refresh is rejected (for example `invalid_grant`), commands fail with `Run: sc-agents login`.
- Endpoints that do not need a user (`search`, `resolve`, `comments`) fall back to a client-credentials token. That token is cached in `tokens.json`, because SoundCloud allows only 50 per 12h per app.

## CLI

```bash
node sc-agents/dist/cli.js <command> [--json] [--limit N]
```

| Command | Description |
|---|---|
| `login [--print-url]` | Browser login (see above) |
| `health` | Credentials present, token validity/expiry, live `/me` check, last rate-limit headers, current back-off. Exits with 2 if the API check fails |
| `me` | Your profile and counts |
| `tracks` | Your tracks with `plays`, `likes`, `reposts`, `comments` |
| `followers` / `followings` | Users following you / users you follow |
| `comments <track>` | Comments on a track. `<track>` is a URN (`soundcloud:tracks:123`), a numeric id or a soundcloud.com URL |
| `search users\|playlists\|tracks <query>` | Search (default 20 results) |
| `resolve <url>` | Resolve a soundcloud.com URL to its API resource |
| `unfollow --plan <csv> [--apply] [--dry-run]` | Unfollow users from a curator plan. **Dry-run unless `--apply`**; see below |
| `follow --plan <csv> [--apply] [--dry-run]` | Re-follow users from a plan (restore mistaken unfollows). **Dry-run unless `--apply`**; see below |

For agents, use `--json`. It prints JSON on stdout, and on failure it prints `{"error": "...", "name": "..."}` and exits non-zero. Lists page through results with `linked_partitioning` and identify items by `urn`.

## Unfollow (gated write)

```bash
node sc-agents/dist/cli.js unfollow --plan <csv> [--apply] [--dry-run] [options]
```

This is the client's only write, and only the CLI offers it. It is meant to be run by hand with the owner's approval.

- **It is a dry-run by default.** A dry-run resolves links, lists your followings and prints/logs what an apply would do. It sends no write request and writes no backup. Only `--apply` calls `DELETE /me/followings/{user_urn}`. If you pass both `--apply` and `--dry-run`, it does a dry-run.
- **Plan CSV** comes from the Followings curator, with the columns `username, link, reason, follows_back, last_upload` and an optional `urn`. Header names are case-insensitive. Quoted fields are supported (commas, `""` and newlines inside quotes; CRLF; BOM). Each row needs a `link` or a `urn`: `soundcloud:users:N` or a bare numeric id. A link with no scheme (`soundcloud.com/x`) gets `https://`. Links are resolved with `GET /resolve` and must resolve to a user. A row that does not resolve is logged as `skipped` / `unresolved` and the run carries on. Duplicate URNs are skipped.
- **Backup first.** Before any `--apply` run it fetches `GET /me/followings` (every page) and writes it to `followings-backup-<ISO timestamp>.json`, then reads the file back to check it. The file goes in the plan's directory unless you pass `--backup-dir`, and is written atomically with mode 600. If the list or the backup fails, the run aborts before any DELETE.
- **It only unfollows users you currently follow.** Everyone else is logged as `skipped` / `not_following` and counted as `skipped_not_following` in the summary.
- **Pacing.** The run works in chunks (`--chunk-size`, default 50) with a pause between chunks (`--pause-sec`, default 180) and none after the last. Each request is also paced by the shared 1 req/s pacer.
- **Daily cap.** `--daily-cap` defaults to 150 per **rolling 24 hours**: the count is the `unfollowed` entries in this run's log with a timestamp in the last 24h. The cap only sees the log you point it at, so keep one log per plan (the default). Candidates over the cap are reported as `deferred`, the run stops with `stopped: "daily_cap"`, and the next run picks them up.
- **Rate limits.** A 429 honours `Retry-After` (falling back to exponential backoff) and pauses every sc-agents process. If 429s continue past `--max-retries` (default 5), the run logs that user as `failed` with status 429, stops with `stopped: "rate_limited"` and exits 3. Re-run the same command later to resume.
- **Auth.** A 401 that a token refresh does not fix, a missing login or a 403 stops the run at once (`stopped: "auth"`, exit 1) with a message saying what to do. After 5 other failures in a row it stops with `too_many_failures`.
- **Resume.** Every run reads the log first and skips URNs that are already `unfollowed`. It also reuses earlier `resolved` link→URN pairs, so a re-run does not call `/resolve` again. Two runs cannot share a log at the same time (`<log>.lock`).
- Tokens and secrets never go into the log, the backup or the output.

| Option | Default | |
|---|---|---|
| `--plan <csv>` | (required) | Curator plan |
| `--apply` | off | Actually unfollow. Without it the run is a dry-run |
| `--dry-run` | on | Forces a dry-run, even with `--apply` |
| `--log <path>` | `<plan dir>/<plan name>.unfollow-log.jsonl` | JSONL action log (appended) |
| `--backup-dir <dir>` | plan's directory | Where the pre-apply backup goes |
| `--chunk-size N` | 50 | Unfollows per chunk |
| `--pause-sec N` | 180 | Pause between chunks |
| `--daily-cap N` | 150 | Max unfollows per rolling 24h, counted from the log |
| `--max-retries N` | 5 | Retries per request on 429/5xx/network errors |
| `--json` | off | Print the summary as JSON |

Progress goes to stderr and the summary to stdout. **Exit codes:** `0` means done. `3` means the run stopped early and can be resumed (daily cap or rate limit): re-run the same command later. `1` means an auth failure, too many failures or another error.

**Log format.** One JSON object per line, appended:

```json
{"timestamp":"2026-12-13T21:07:49.657Z","run_id":"2026-12-13T21:07:48.464Z-5c256a","mode":"apply","username":"someone","link":"https://soundcloud.com/someone","urn":"soundcloud:users:123","action":"unfollowed","reason":null,"http_status":200,"error":null}
```

`action` is one of `resolved`, `unfollowed`, `dry_run` (would unfollow), `skipped` or `failed`. When `action` is `skipped`, `reason` is one of `not_following`, `already_unfollowed`, `unresolved`, `no_link_or_urn` or `duplicate`. `mode` is `apply` or `dry_run`.

**Backup format.**

```json
{ "taken_at": "2026-12-13T21:10:00.000Z", "count": 1758, "followings": [ { "urn": "soundcloud:users:123", "username": "...", "permalink_url": "...", ... } ] }
```

`followings` holds the API's user objects unchanged. To undo an unfollow, put the users in a plan and use the gated [`follow`](#follow-gated-re-follow) command.

**Example.**

```bash
# 1. Dry-run: what would happen (no writes, no backup)
node sc-agents/dist/cli.js unfollow --plan ~/v2h/followings/unfollow-plan.csv

# 2. Apply, with the owner's approval: backup, then up to 150 unfollows in chunks of 50, 3 min apart
node sc-agents/dist/cli.js unfollow --plan ~/v2h/followings/unfollow-plan.csv --apply

# 3. Next day (or after a 429 stop): same command resumes from the log
node sc-agents/dist/cli.js unfollow --plan ~/v2h/followings/unfollow-plan.csv --apply
```

The log is written to `~/v2h/followings/unfollow-plan.unfollow-log.jsonl` and the backup to `~/v2h/followings/followings-backup-<timestamp>.json`.

## Follow (gated re-follow)

```bash
node sc-agents/dist/cli.js follow --plan <csv> [--apply] [--dry-run] [options]
```

The mirror image of `unfollow`, for restoring accounts that were unfollowed by mistake. It takes the same options, plan format and safety rules, with these differences:

- `--apply` calls `POST /me/followings/{user_urn}`. Nothing else is written: no likes, reposts, playlists, comments or messages.
- A planned user SoundCloud already lists as followed is reported as `already-followed`, logged as `skipped` / `already_following`, and gets no POST. A user this log already records as `followed` is skipped as `already_followed` (resume).
- When a row has both a `link` and a `urn`, the link is still resolved and must match the urn; a mismatch is skipped as `unresolved`. If the link no longer resolves (e.g. a renamed permalink), the urn is used and a warning is printed.
- The log defaults to `<plan dir>/<plan name>.follow-log.jsonl`. `action` is one of `resolved`, `followed`, `dry_run` (would follow), `skipped` or `failed`. The daily cap (default 150 per rolling 24h) counts `followed` entries in that log.
- The pre-apply backup, chunking (50, 180 s pause), 429/`Retry-After` handling, `--max-retries`, the run lock and the exit codes (0 done, 3 resumable cap/429 stop, 1 auth/too many failures/other) are the same as for `unfollow`.

`plans/restore-keep-list.csv` holds the 12 keep-list accounts the 2026-12-19 unfollow batch removed by mistake:

```bash
# 1. Dry-run (no writes, no backup)
node sc-agents/dist/cli.js follow --plan sc-agents/plans/restore-keep-list.csv

# 2. Apply, with the owner's approval: backup, then the 12 follows (one chunk)
node sc-agents/dist/cli.js follow --plan sc-agents/plans/restore-keep-list.csv --apply
```

The log, lock and backups written next to the plan are git-ignored.

## MCP server

A stdio MCP server over the same core. It exposes these read-only tools, all marked `readOnlyHint`. Unfollow and follow are deliberately CLI-only:

`sc_health`, `sc_me`, `sc_my_tracks`, `sc_followers`, `sc_followings`, `sc_track_comments`, `sc_search`, `sc_resolve`.

Login is deliberately not a tool. Run the CLI `login` once.

Register it with an Orca bot (use the absolute path of your checkout):

```bash
orca bot tools add "node /Users/vanya2h/Repos/soundcloud-dl/sc-agents/dist/mcp.js" --name soundcloud
```

Claude Code:

```bash
claude mcp add soundcloud -- node /Users/vanya2h/Repos/soundcloud-dl/sc-agents/dist/mcp.js
```

## Library use

```ts
import { SoundCloudClient } from './src/client.js';
const sc = SoundCloudClient.create();
const tracks = await sc.myTracks({ limit: 100 });
```

## Development

```bash
pnpm --filter @soundcloud-dl/sc-agents test       # vitest, mocked HTTP; never hits the network
pnpm --filter @soundcloud-dl/sc-agents typecheck
```

The tests cover the token store: atomic writes, mode 600, a single refresh under concurrency, stale-lock recovery, and client-credentials caching. They also cover pagination, 429/5xx/network backoff, 401 refresh, redirect host pinning and cross-process pacing. The `unfollow` tests run against a fake API with an injected sleep. They cover: dry-run sends no DELETE, chunking and the pause, the rolling daily cap, resume from the log, the backup written before the first DELETE and the abort when it fails, not-following skips, link resolution and unresolved rows, `Retry-After` waits, stopping cleanly after repeated 429s, and 403 stops. The `follow` tests cover the same ground for POSTs, plus already-followed skips, the link/urn cross-check and the shipped restore plan.
