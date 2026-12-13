import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { AUTHORIZE_URL, EXPECTED_REDIRECT_URI, type AppCredentials } from './config.js';
import type { TokenStore, UserTokens } from './tokens.js';

const b64url = (buf: Buffer) => buf.toString('base64url');

export function createPkce() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function buildAuthorizeUrl(creds: AppCredentials, challenge: string, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('client_id', creds.clientId);
  url.searchParams.set('redirect_uri', creds.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  return url.toString();
}

function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

export interface LoginOptions {
  tokens: TokenStore;
  credentials: AppCredentials;
  timeoutMs?: number;
  /** Print the authorize URL (contains the public client_id) instead of only opening it. */
  printUrl?: boolean;
  log?: (msg: string) => void;
  open?: (url: string) => void;
}

/**
 * OAuth 2.1 authorization-code + PKCE (S256) login through a loopback redirect
 * on 127.0.0.1:8765. Stores the resulting tokens in the token store.
 */
export async function login(opts: LoginOptions): Promise<UserTokens> {
  const { credentials, tokens, timeoutMs = 5 * 60_000, log = (m) => process.stderr.write(m + '\n') } = opts;
  if (credentials.redirectUri !== EXPECTED_REDIRECT_URI) {
    throw new Error(`SOUNDCLOUD_REDIRECT_URI must be exactly ${EXPECTED_REDIRECT_URI} (it is registered on the app)`);
  }
  const redirect = new URL(credentials.redirectUri);
  const { verifier, challenge } = createPkce();
  const state = b64url(randomBytes(16));
  const authUrl = buildAuthorizeUrl(credentials, challenge, state);

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', credentials.redirectUri);
      if (u.pathname !== redirect.pathname) {
        res.writeHead(404).end();
        return;
      }
      const err = u.searchParams.get('error');
      const gotCode = u.searchParams.get('code');
      const gotState = u.searchParams.get('state');
      const finish = (status: number, msg: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(`<!doctype html><meta charset="utf-8"><title>sc-agents</title><p style="font:16px system-ui;margin:3em">${msg}</p>`);
      };
      if (err) {
        finish(400, 'Authorization was not granted. You can close this tab.');
        done(new Error(`Authorization failed: ${err}`));
      } else if (!gotCode || gotState !== state) {
        finish(400, 'Invalid callback (state mismatch). You can close this tab.');
        done(new Error('OAuth callback state mismatch or missing code'));
      } else {
        finish(200, 'sc-agents is connected to SoundCloud. You can close this tab.');
        done(undefined, gotCode);
      }
    });
    const timer = setTimeout(() => done(new Error('Login timed out after 5 minutes')), timeoutMs);
    function done(err?: Error, value?: string) {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      if (err) reject(err);
      else resolve(value!);
    }
    server.on('error', (e: NodeJS.ErrnoException) =>
      done(
        e.code === 'EADDRINUSE'
          ? new Error(`Port ${redirect.port} is busy (is the browser extension's login open?). Close it and retry.`)
          : e,
      ),
    );
    server.listen(Number(redirect.port), redirect.hostname, () => {
      log('Opening SoundCloud in your browser. Click "Connect"/"Allow" to grant read access.');
      if (opts.printUrl) log(`If it did not open, visit:\n${authUrl}`);
      (opts.open ?? openBrowser)(authUrl);
    });
  });

  return tokens.exchangeCode(code, verifier);
}
