import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPaths, type AppCredentials } from '../src/config.js';

export const creds: AppCredentials = {
  clientId: 'test-client-id',
  clientSecret: 'test-client-secret',
  redirectUri: 'http://127.0.0.1:8765/',
};

export function tmpPaths() {
  return defaultPaths(mkdtempSync(join(tmpdir(), 'sc-agents-test-')));
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
  });
}

export interface Call {
  url: string;
  init?: RequestInit;
}

/** Fetch mock that records calls and answers from a handler. */
export function mockFetch(handler: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init, calls.length);
  }) as typeof fetch;
  return { fetch: fn, calls };
}

export const formBody = (init?: RequestInit) => new URLSearchParams(String(init?.body ?? ''));
