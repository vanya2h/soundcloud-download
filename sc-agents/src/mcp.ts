#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SoundCloudClient } from './client.js';
import * as ops from './ops.js';

/**
 * Read-only SoundCloud MCP server (stdio). Exposes the same operations as the CLI.
 * Login is not a tool: it needs a human to click Allow. Run `sc-agents login` once.
 */

const client = SoundCloudClient.create();
const server = new McpServer({ name: 'sc-agents', version: '0.1.0' });

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const limit = z.number().int().positive().max(2000).optional().describe('Max items to return');

async function run(fn: () => Promise<unknown>) {
  try {
    const data = await fn();
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text' as const, text: `error: ${(err as Error).message}` }] };
  }
}

server.registerTool(
  'sc_health',
  { title: 'SoundCloud health', description: 'Check login/token validity, API reachability and rate-limit status.', annotations: readOnly },
  () => run(() => ops.health(client)),
);

server.registerTool(
  'sc_me',
  { title: 'My profile', description: "The logged-in account's profile and counts.", annotations: readOnly },
  () => run(() => ops.me(client)),
);

server.registerTool(
  'sc_my_tracks',
  {
    title: 'My tracks',
    description: "The logged-in account's own tracks with plays, likes, reposts and comment counts.",
    inputSchema: { limit },
    annotations: readOnly,
  },
  ({ limit }) => run(() => ops.tracks(client, limit)),
);

server.registerTool(
  'sc_followers',
  { title: 'Followers', description: 'Users following the logged-in account.', inputSchema: { limit }, annotations: readOnly },
  ({ limit }) => run(() => ops.followers(client, limit)),
);

server.registerTool(
  'sc_followings',
  { title: 'Followings', description: 'Users the logged-in account follows.', inputSchema: { limit }, annotations: readOnly },
  ({ limit }) => run(() => ops.followings(client, limit)),
);

server.registerTool(
  'sc_track_comments',
  {
    title: 'Track comments',
    description: 'Comments on a track. Accepts a track URN (soundcloud:tracks:123), numeric id, or soundcloud.com URL.',
    inputSchema: { track: z.string().min(1).describe('Track URN, id or URL'), limit },
    annotations: readOnly,
  },
  ({ track, limit }) => run(() => ops.comments(client, track, limit)),
);

server.registerTool(
  'sc_search',
  {
    title: 'Search SoundCloud',
    description: 'Search users, tracks or playlists.',
    inputSchema: {
      kind: z.enum(['users', 'tracks', 'playlists']),
      query: z.string().min(1),
      limit: z.number().int().positive().max(200).optional().describe('Max results (default 20)'),
    },
    annotations: readOnly,
  },
  ({ kind, query, limit }) => run(() => ops.search(client, kind, query, limit)),
);

server.registerTool(
  'sc_resolve',
  {
    title: 'Resolve URL',
    description: 'Resolve a soundcloud.com URL to its API resource (track, user, playlist).',
    inputSchema: { url: z.string().url() },
    annotations: readOnly,
  },
  ({ url }) => run(() => ops.resolve(client, url)),
);

await server.connect(new StdioServerTransport());
