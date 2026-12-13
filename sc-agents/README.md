# sc-agents

Read-only access to the **official SoundCloud API** (`api.soundcloud.com`) for V2H's agents. Everything goes through one shared client, which a CLI and a local MCP server both use.

- Official API only. It never calls `api-v2` or uses scraped `client_id`s. The HTTP layer refuses any other host.
- **Read-only.** It has no write endpoints: no follow, comment, like, repost or track updates.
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

For agents, use `--json`. It prints JSON on stdout, and on failure it prints `{"error": "...", "name": "..."}` and exits non-zero. Lists page through results with `linked_partitioning` and identify items by `urn`.

## MCP server

A stdio MCP server over the same core. It exposes these read-only tools, all marked `readOnlyHint`:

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

The tests cover the token store: atomic writes, mode 600, a single refresh under concurrency, stale-lock recovery, and client-credentials caching. They also cover pagination, 429/5xx/network backoff, 401 refresh, redirect host pinning and cross-process pacing.
