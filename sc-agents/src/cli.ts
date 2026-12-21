#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { SoundCloudClient, type SearchKind } from './client.js';
import { loadCredentials } from './config.js';
import { login } from './oauth.js';
import * as ops from './ops.js';
import { runFollow } from './follow.js';
import { DEFAULTS, runUnfollow } from './unfollow.js';

const USAGE = `sc-agents — SoundCloud API for agents (read-only, plus gated unfollow/follow)

Usage: sc-agents <command> [args] [--json] [--limit N]

Commands:
  login [--print-url]           Authorize in the browser (PKCE, loopback 127.0.0.1:8765)
  health                        Token validity, API reachability, rate-limit status
  me                            Your profile
  tracks                        Your tracks with plays/likes/reposts/comments
  followers                     Users following you
  followings                    Users you follow
  comments <track>              Comments on a track (URN, numeric id or URL)
  search users|playlists|tracks <query>
  resolve <url>                 Resolve a soundcloud.com URL to its API resource
  unfollow --plan <csv> [--apply] [--dry-run]
                                Unfollow the users in a curator plan. Dry-run unless --apply
                                (--dry-run wins over --apply). See README for the log/backup.
  follow --plan <csv> [--apply] [--dry-run]
                                Re-follow the users in a plan (restore mistaken unfollows).
                                Dry-run unless --apply (--dry-run wins). Same options as unfollow.

Unfollow / follow options:
  --log <path>            JSONL action log (default: <plan>.unfollow-log.jsonl / <plan>.follow-log.jsonl)
  --backup-dir <dir>      Where --apply writes the followings backup (default: plan's directory)
  --chunk-size N          Unfollows/follows per chunk (default ${DEFAULTS.chunkSize})
  --pause-sec N           Pause between chunks in seconds (default ${DEFAULTS.pauseMs / 1000})
  --daily-cap N           Max unfollows/follows per rolling 24h, counted from the log (default ${DEFAULTS.dailyCap})
  --max-retries N         Retries per request on 429/5xx before stopping (default 5)

Options:
  --json        Machine-readable JSON on stdout (for agents)
  --limit N     Max items for list commands
`;

function print(data: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (Array.isArray(data)) {
    if (!data.length) {
      console.log('(none)');
      return;
    }
    console.table(data);
    console.log(`${data.length} item(s)`);
    return;
  }
  console.dir(data, { depth: 6 });
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      limit: { type: 'string' },
      'print-url': { type: 'boolean', default: false },
      plan: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      log: { type: 'string' },
      'backup-dir': { type: 'string' },
      'chunk-size': { type: 'string' },
      'pause-sec': { type: 'string' },
      'daily-cap': { type: 'string' },
      'max-retries': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [cmd, ...args] = positionals;
  if (values.help || !cmd) {
    process.stdout.write(USAGE);
    return cmd || values.help ? 0 : 1;
  }
  const json = values.json!;
  const limit = values.limit !== undefined ? Number(values.limit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) throw new Error('--limit must be a positive integer');

  const int = (name: string, min: number): number | undefined => {
    const raw = (values as Record<string, unknown>)[name] as string | undefined;
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}`);
    return n;
  };
  const maxRetries = int('max-retries', 0);

  const client = SoundCloudClient.create(maxRetries !== undefined ? { http: { maxRetries } } : {});
  const need = (n: number, what: string) => {
    if (args.length < n) throw new Error(`Usage: sc-agents ${cmd} ${what}`);
  };

  switch (cmd) {
    case 'login': {
      const user = await login({ tokens: client.tokens, credentials: loadCredentials(client.paths), printUrl: values['print-url'] });
      const who = await ops.me(client).catch(() => null);
      print({ ok: true, user: who?.username ?? null, urn: who?.urn ?? null, expires_at: new Date(user.expires_at).toISOString() }, json);
      return 0;
    }
    case 'health': {
      const h = await ops.health(client);
      print(h, json);
      return (h.api as { ok?: boolean } | undefined)?.ok === false ? 2 : 0;
    }
    case 'me':
      print(await ops.me(client), json);
      return 0;
    case 'tracks':
      print(await ops.tracks(client, limit), json);
      return 0;
    case 'followers':
      print(await ops.followers(client, limit), json);
      return 0;
    case 'followings':
      print(await ops.followings(client, limit), json);
      return 0;
    case 'comments':
      need(1, '<track urn|id|url>');
      print(await ops.comments(client, args[0], limit), json);
      return 0;
    case 'search': {
      need(2, 'users|playlists|tracks <query>');
      const kind = args[0] as SearchKind;
      if (!['users', 'playlists', 'tracks'].includes(kind)) throw new Error('search kind must be users, playlists or tracks');
      print(await ops.search(client, kind, args.slice(1).join(' '), limit), json);
      return 0;
    }
    case 'resolve':
      need(1, '<url>');
      print(await ops.resolve(client, args[0]), json);
      return 0;
    case 'unfollow': {
      if (!values.plan) throw new Error('Usage: sc-agents unfollow --plan <csv> [--apply] [--dry-run]');
      const pauseSec = int('pause-sec', 0);
      const summary = await runUnfollow(
        client,
        {
          planPath: values.plan,
          // Dry-run is the default, and wins if both flags are given.
          apply: values.apply! && !values['dry-run'],
          logPath: values.log,
          backupDir: values['backup-dir'],
          chunkSize: int('chunk-size', 1),
          pauseMs: pauseSec !== undefined ? pauseSec * 1000 : undefined,
          dailyCap: int('daily-cap', 0),
        },
        { print: (line) => process.stderr.write(line + '\n') },
      );
      print(summary, json);
      if (summary.stopped === 'auth' || summary.stopped === 'too_many_failures') return 1;
      return summary.stopped ? 3 : 0;
    }
    case 'follow': {
      if (!values.plan) throw new Error('Usage: sc-agents follow --plan <csv> [--apply] [--dry-run]');
      const pauseSec = int('pause-sec', 0);
      const summary = await runFollow(
        client,
        {
          planPath: values.plan,
          // Dry-run is the default, and wins if both flags are given.
          apply: values.apply! && !values['dry-run'],
          logPath: values.log,
          backupDir: values['backup-dir'],
          chunkSize: int('chunk-size', 1),
          pauseMs: pauseSec !== undefined ? pauseSec * 1000 : undefined,
          dailyCap: int('daily-cap', 0),
        },
        { print: (line) => process.stderr.write(line + '\n') },
      );
      print(summary, json);
      if (summary.stopped === 'auth' || summary.stopped === 'too_many_failures') return 1;
      return summary.stopped ? 3 : 0;
    }
    default:
      process.stderr.write(`Unknown command: ${cmd}\n\n${USAGE}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    if (process.argv.includes('--json')) process.stdout.write(JSON.stringify({ error: err.message, name: err.name }) + '\n');
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(1);
  },
);
