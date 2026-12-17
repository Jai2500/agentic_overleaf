import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerCompileMode, ServerCompileRunner } from '../src/compiler/serverCompiler.js';
import { createServer, type ColatexServerInstance } from '../src/server.js';

export interface TestHarness {
  server: ColatexServerInstance;
  baseUrl: string;
  dataDir: string;
  cleanup: () => Promise<void>;
}

export async function startTestServer(opts?: {
  diagnosticStormDelayMs?: number;
  autoSnapshotIdleMs?: number;
  dataDir?: string;
  staticWebDir?: string;
  serverCompile?: ServerCompileMode;
  maxConcurrentCompiles?: number;
  compileTimeoutMs?: number;
  compileRunner?: ServerCompileRunner;
  allowedOrigins?: string[];
  publicOrigin?: string;
  accessSecret?: string;
  inviteOnly?: boolean;
  trustProxy?: boolean | string | string[];
  rateLimitEnabled?: boolean;
  maxYjsDocStateBytes?: number;
  maxYjsGlobalConnections?: number;
  maxYjsPerPrincipalConnections?: number;
  keepDataDirOnCleanup?: boolean;
}): Promise<TestHarness> {
  const dataDir = opts?.dataDir ?? mkdtempSync(path.join(os.tmpdir(), 'colatex-server-test-'));
  const server = await createServer({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    staticWebDir: opts?.staticWebDir,
    diagnosticStormDelayMs: opts?.diagnosticStormDelayMs ?? 120,
    autoSnapshotIdleMs: opts?.autoSnapshotIdleMs,
    serverCompile: opts?.serverCompile ?? (opts?.compileRunner ? 'auto' : 'off'),
    maxConcurrentCompiles: opts?.maxConcurrentCompiles,
    compileTimeoutMs: opts?.compileTimeoutMs,
    compileRunner: opts?.compileRunner,
    allowedOrigins: opts?.allowedOrigins,
    publicOrigin: opts?.publicOrigin,
    accessSecret: opts?.accessSecret,
    inviteOnly: opts?.inviteOnly,
    trustProxy: opts?.trustProxy,
    rateLimitEnabled: opts?.rateLimitEnabled,
    maxYjsDocStateBytes: opts?.maxYjsDocStateBytes,
    maxYjsGlobalConnections: opts?.maxYjsGlobalConnections,
    maxYjsPerPrincipalConnections: opts?.maxYjsPerPrincipalConnections,
    logger: false,
  });
  const info = await server.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  return {
    server,
    baseUrl,
    dataDir,
    cleanup: async () => {
      await server.stop();
      if (!opts?.keepDataDirOnCleanup) {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

export async function apiJson<T = unknown>(
  baseUrl: string,
  urlPath: string,
  opts: {
    method?: string;
    token?: string;
    cookie?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.Cookie = opts.cookie;
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (Buffer.isBuffer(opts.body) || opts.body instanceof Uint8Array) {
      body = opts.body as BodyInit;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method ?? 'GET',
    headers,
    body,
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // Keep raw text
  }
  return { status: res.status, data: data as T, headers: res.headers };
}
