import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Official API only. Never api-v2. */
export const API_BASE = 'https://api.soundcloud.com';
export const AUTHORIZE_URL = 'https://secure.soundcloud.com/authorize';
export const TOKEN_URL = 'https://secure.soundcloud.com/oauth/token';
/** Must match the app registration exactly (shared with the browser extension). */
export const EXPECTED_REDIRECT_URI = 'http://127.0.0.1:8765/';

export interface Paths {
  dir: string;
  envFile: string;
  tokensFile: string;
  paceFile: string;
  rateLimitFile: string;
}

export function defaultPaths(dir = process.env.SC_AGENTS_CONFIG_DIR ?? join(homedir(), '.config', 'v2h-soundcloud')): Paths {
  return {
    dir,
    envFile: join(dir, '.env'),
    tokensFile: join(dir, 'tokens.json'),
    paceFile: join(dir, 'pace.json'),
    rateLimitFile: join(dir, 'ratelimit.json'),
  };
}

export interface AppCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/** Minimal .env parser: KEY=VALUE lines, optional quotes, # comments. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[m[1]] = value;
  }
  return out;
}

/**
 * Reads app credentials from the .env file at runtime. Values are never logged;
 * error messages name only the missing keys.
 */
export function loadCredentials(paths: Paths): AppCredentials {
  let text: string;
  try {
    text = readFileSync(paths.envFile, 'utf8');
  } catch {
    throw new Error(`Credentials file not found: ${paths.envFile}`);
  }
  const env = parseEnv(text);
  const missing = ['SOUNDCLOUD_CLIENT_ID', 'SOUNDCLOUD_CLIENT_SECRET', 'SOUNDCLOUD_REDIRECT_URI'].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing in ${paths.envFile}: ${missing.join(', ')}`);
  return {
    clientId: env.SOUNDCLOUD_CLIENT_ID,
    clientSecret: env.SOUNDCLOUD_CLIENT_SECRET,
    redirectUri: env.SOUNDCLOUD_REDIRECT_URI,
  };
}
