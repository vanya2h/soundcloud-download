#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { SoundCloudClient, type SearchKind } from './client.js';
import { loadCredentials } from './config.js';
import { login } from './oauth.js';
import * as ops from './ops.js';

const USAGE = `sc-agents — read-only SoundCloud API for agents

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

  const client = SoundCloudClient.create();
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
