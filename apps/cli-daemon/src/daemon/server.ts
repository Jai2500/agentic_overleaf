import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  WS_KEEPALIVE_INTERVAL_MS,
  type CompileReport,
} from '@colatex/shared';
import { WebSocket, WebSocketServer } from 'ws';
import type { EnvironmentStatus } from '../compiler/env.js';
import {
  type BuildLifecycleEvent,
  type CompilerRunner,
  validateRootTexPath,
} from '../compiler/runner.js';
import {
  isForbiddenProjectFilePath,
  resolveSafeProjectPath,
  SAFE_ENTITY_ID_RE,
} from './sync.js';
import { spawnTerminalSession, type TerminalSession } from './terminal.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
export const MAX_CONCURRENT_TERMINALS = 4;
export const MAX_CONCURRENT_SSE_CLIENTS = 16;

function constantTimeTokenEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Validate HTTP `Host` header strictly against loopback (`127.0.0.1`, `localhost`, `[::1]`)
 * with optional numeric port to block DNS rebinding attacks.
 */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  const match = LOOPBACK_HOST_HEADER_RE.exec(trimmed);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number.parseInt(match[1], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve and confine a requested terminal `cwd` strictly within `baseCwd` using `realpathSync`.
 * Returns `null` if the requested path does not exist, is not a directory, or escapes `baseCwd`.
 */
export function resolveConfinedTerminalCwd(
  baseCwd: string,
  requestedCwd?: string | null,
): string | null {
  const resolvedBase = path.resolve(baseCwd);
  let realBase: string;
  try {
    realBase = fsSync.realpathSync(resolvedBase);
  } catch {
    realBase = resolvedBase;
  }

  if (!requestedCwd || !requestedCwd.trim()) {
    return realBase;
  }

  const trimmed = requestedCwd.trim();
  if (trimmed.includes('\0')) return null;

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realBase, trimmed);

  let realCandidate: string;
  try {
    realCandidate = fsSync.realpathSync(candidate);
    if (!fsSync.statSync(realCandidate).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  const basePrefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  if (realCandidate !== realBase && !realCandidate.startsWith(basePrefix)) {
    return null;
  }
  return realCandidate;
}

export interface ProposalMaterializer {
  (
    proposalId: string,
    inlineFiles?: Record<string, string>,
  ): Promise<{ previewWorkDir: string; previewOutDir: string }>;
}

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  projectId: string;
  compiler: CompilerRunner;
  pairingToken?: string;
  allowedOrigins?: string[];
  allowedHostnames?: string[];
  localOnly?: boolean;
  autoCompile?: boolean;
  onAutoCompileChange?: (enabled: boolean) => void;
  idleTimeoutMs?: number;
  onIdleTimeout?: () => Promise<void> | void;
  terminalEnabled?: boolean;
  terminalCwd?: string;
  environment?: EnvironmentStatus;
  version?: string;
  materializeProposal?: ProposalMaterializer;
  beforeCanonicalBuild?: () => Promise<void> | void;
}

export interface DaemonHealthResponse {
  status: 'ok';
  version: string;
  host: string;
  port: number;
  project_id: string;
  root_tex: string;
  engine: string;
  available_engines: string[];
  can_compile: boolean;
  latest_build_id: string | null;
  latest_report: CompileReport | null;
  pairing_required: boolean;
  paired: boolean;
  local_only: boolean;
  auto_compile: boolean;
  terminal_enabled: boolean;
  terminal_cwd: string | null;
}

export interface OriginPolicyOptions {
  allowedOrigins?: string[];
  allowedHostnames?: string[];
}

function normalizeOriginValue(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isAllowedOrigin(
  origin: string | undefined,
  allowlistOrOpts?: string[] | OriginPolicyOptions,
): boolean {
  if (!origin) return false;
  const normalizedOrigin = normalizeOriginValue(origin);
  if (!normalizedOrigin) return false;

  const allowedOrigins = Array.isArray(allowlistOrOpts)
    ? allowlistOrOpts
    : allowlistOrOpts?.allowedOrigins;
  const allowedHostnames = Array.isArray(allowlistOrOpts)
    ? undefined
    : allowlistOrOpts?.allowedHostnames;

  if (allowedOrigins && allowedOrigins.length > 0) {
    const normalizedAllowlist = allowedOrigins
      .map(normalizeOriginValue)
      .filter((v): v is string => v !== null);
    if (normalizedAllowlist.includes(normalizedOrigin)) {
      return true;
    }
    // When explicit allowedOrigins are configured, do NOT wildcard-allow arbitrary loopback ports;
    // only allow explicitly configured allowedHostnames if passed programmatically.
    if (allowedHostnames && allowedHostnames.length > 0) {
      try {
        const host = new URL(normalizedOrigin).hostname.toLowerCase();
        if (allowedHostnames.some((h) => h.trim().toLowerCase() === host)) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  try {
    const parsed = new URL(normalizedOrigin);
    const host = parsed.hostname.toLowerCase();
    // Always allow loopback origins (http:// or https:// localhost / 127.0.0.1 / [::1])
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true;
    }
    // Allow explicitly configured hostnames if passed programmatically
    if (
      allowedHostnames &&
      allowedHostnames.some((h) => h.trim().toLowerCase() === host)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const MAX_INLINE_PROPOSAL_FILES = 200;
const FORBIDDEN_INLINE_FILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeDecodeUriComponent(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpRequestValidationError(
      400,
      'invalid_uri_encoding',
      `Malformed percent-encoding in ${label}.`,
    );
  }
}

function validateInlineProposalFiles(
  rawFiles: unknown,
  workDir: string,
): Record<string, string> | undefined {
  if (rawFiles === undefined) return undefined;
  if (rawFiles === null || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    throw new HttpRequestValidationError(
      400,
      'invalid_files_payload',
      'Request field "files" must be a JSON object mapping relative file paths to strings.',
    );
  }
  const ownKeys = Object.getOwnPropertyNames(rawFiles);
  if (ownKeys.length > MAX_INLINE_PROPOSAL_FILES) {
    throw new HttpRequestValidationError(
      400,
      'too_many_files',
      `Request field "files" exceeds maximum of ${MAX_INLINE_PROPOSAL_FILES} files.`,
    );
  }
  const validated = Object.create(null) as Record<string, string>;
  const record = rawFiles as Record<string, unknown>;
  for (const relPath of ownKeys) {
    if (FORBIDDEN_INLINE_FILE_KEYS.has(relPath)) {
      throw new HttpRequestValidationError(
        400,
        'invalid_files_payload',
        `Disallowed property key "${relPath}" in "files".`,
      );
    }
    if (isForbiddenProjectFilePath(relPath)) {
      throw new HttpRequestValidationError(
        400,
        'forbidden_file',
        `Forbidden file path "${relPath}" is not permitted.`,
      );
    }
    const content = record[relPath];
    if (typeof content !== 'string') {
      throw new HttpRequestValidationError(
        400,
        'invalid_file_content',
        `File content for "${relPath}" must be a string.`,
      );
    }
    try {
      resolveSafeProjectPath(workDir, relPath);
    } catch (err) {
      throw new HttpRequestValidationError(
        400,
        'invalid_file_path',
        err instanceof Error ? err.message : `Invalid file path "${relPath}".`,
      );
    }
    validated[relPath] = content;
  }
  return validated;
}

class HttpRequestValidationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 10 * 1024 * 1024) {
      throw new HttpRequestValidationError(413, 'payload_too_large', 'Request body too large.');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpRequestValidationError(
      415,
      'unsupported_media_type',
      'Non-empty JSON request bodies must specify Content-Type: application/json.',
    );
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new HttpRequestValidationError(400, 'invalid_json', 'Malformed JSON request body.');
  }
}

/**
 * Local Companion Daemon HTTP + WebSocket Server.
 * Strictly binds to loopback (`127.0.0.1`), serves Day-1 PNA CORS headers,
 * serves local PDFs & SyncTeX queries, builds proposal previews, and streams build events.
 */
export class DaemonServer {
  readonly host: string;
  private boundPort: number;
  readonly projectId: string;
  readonly compiler: CompilerRunner;
  readonly pairingToken?: string;
  readonly allowedOrigins?: string[];
  readonly allowedHostnames?: string[];
  readonly localOnly: boolean;
  readonly version: string;
  private autoCompileEnabled: boolean;
  private readonly onAutoCompileChange?: (enabled: boolean) => void;
  readonly idleTimeoutMs: number;
  private readonly onIdleTimeout?: () => Promise<void> | void;
  readonly terminalEnabled: boolean;
  readonly terminalCwd: string;
  private environment?: EnvironmentStatus;
  private readonly materializeProposal?: ProposalMaterializer;
  private readonly beforeCanonicalBuild?: () => Promise<void> | void;

  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly terminalWss: WebSocketServer;
  private readonly sseClients = new Set<ServerResponse>();
  private readonly activeTerminals = new Set<TerminalSession>();
  private pendingTerminals = 0;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private idleCheckTimer: NodeJS.Timeout | null = null;
  private lastActivityAt = Date.now();
  private activeBuildsCount = 0;
  private readonly lifecycleHandler: (event: BuildLifecycleEvent) => void;
  private readonly proposalBuildQueues = new Map<string, Promise<unknown>>();

  constructor(options: DaemonServerOptions) {
    const host = options.host ?? DEFAULT_DAEMON_HOST;
    if (!LOOPBACK_HOSTS.has(host)) {
      throw new Error(
        `DaemonServer refuses to bind to non-loopback host "${host}". Only loopback (127.0.0.1 / ::1 / localhost) is permitted.`,
      );
    }

    const normalizedPairingToken = options.pairingToken?.trim() || undefined;
    const terminalEnabled = options.terminalEnabled ?? false;
    if (terminalEnabled && !normalizedPairingToken) {
      throw new Error(
        'DaemonServer refuses to enable terminal PTY (--enable-terminal) without a pairing token. Provide a non-empty pairingToken.',
      );
    }

    this.host = host;
    this.boundPort = options.port ?? DEFAULT_DAEMON_PORT;
    this.projectId = options.projectId;
    this.compiler = options.compiler;
    this.pairingToken = normalizedPairingToken;
    this.allowedOrigins = options.allowedOrigins;
    this.allowedHostnames = options.allowedHostnames;
    this.localOnly = options.localOnly ?? false;
    this.autoCompileEnabled = options.autoCompile ?? false;
    this.onAutoCompileChange = options.onAutoCompileChange;
    this.idleTimeoutMs =
      typeof options.idleTimeoutMs === 'number' && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : 0;
    this.onIdleTimeout = options.onIdleTimeout;
    this.terminalEnabled = terminalEnabled;
    this.terminalCwd = path.resolve(options.terminalCwd ?? process.cwd());
    this.environment = options.environment;
    this.version = options.version ?? '0.1.0';
    this.materializeProposal = options.materializeProposal;
    this.beforeCanonicalBuild = options.beforeCanonicalBuild;

    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.terminalWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    this.lifecycleHandler = (event) => {
      this.touchActivity();
      if (event.type === 'building') {
        this.activeBuildsCount += 1;
      } else {
        this.activeBuildsCount = Math.max(0, this.activeBuildsCount - 1);
      }
      this.broadcastLifecycleEvent(event);
    };
    this.compiler.on('lifecycle', this.lifecycleHandler);
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get autoCompile(): boolean {
    return this.autoCompileEnabled;
  }

  setAutoCompile(enabled: boolean): void {
    this.autoCompileEnabled = enabled;
    this.onAutoCompileChange?.(enabled);
  }

  setEnvironment(env: EnvironmentStatus): void {
    this.environment = env;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off('error', onError);
        const addr = this.server.address() as AddressInfo | null;
        if (addr && typeof addr.port === 'number') {
          this.boundPort = addr.port;
        }
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.boundPort, this.host);
    });

    this.keepaliveTimer = setInterval(() => {
      for (const client of this.wss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.ping();
        }
      }
      for (const client of this.terminalWss.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.ping();
        }
      }
      for (const sseRes of this.sseClients) {
        if (sseRes.writableEnded || sseRes.destroyed) {
          this.sseClients.delete(sseRes);
          continue;
        }
        try {
          sseRes.write(': keepalive\n\n');
        } catch {
          this.sseClients.delete(sseRes);
        }
      }
    }, WS_KEEPALIVE_INTERVAL_MS);
    this.keepaliveTimer.unref();

    this.touchActivity();
    if (this.idleTimeoutMs > 0) {
      const checkIntervalMs = Math.min(Math.max(40, Math.floor(this.idleTimeoutMs / 4)), 15_000);
      this.idleCheckTimer = setInterval(() => {
        if (
          this.wss.clients.size > 0 ||
          this.terminalWss.clients.size > 0 ||
          this.sseClients.size > 0 ||
          this.activeBuildsCount > 0
        ) {
          this.touchActivity();
          return;
        }
        if (Date.now() - this.lastActivityAt >= this.idleTimeoutMs) {
          if (this.idleCheckTimer) {
            clearInterval(this.idleCheckTimer);
            this.idleCheckTimer = null;
          }
          if (this.onIdleTimeout) {
            void this.onIdleTimeout();
          } else {
            void this.stop();
          }
        }
      }, checkIntervalMs);
      this.idleCheckTimer.unref();
    }

    return {
      host: this.host,
      port: this.boundPort,
      url: this.baseUrl,
    };
  }

  touchActivity(): void {
    this.lastActivityAt = Date.now();
  }

  async stop(): Promise<void> {
    this.compiler.off('lifecycle', this.lifecycleHandler);
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    for (const term of this.activeTerminals) {
      try {
        term.kill();
      } catch {
        // ignore
      }
    }
    this.activeTerminals.clear();
    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    for (const client of this.terminalWss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    for (const sseRes of this.sseClients) {
      try {
        sseRes.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    await new Promise<void>((resolve) => {
      this.terminalWss.close(() => {
        this.wss.close(() => {
          this.server.close(() => resolve());
        });
      });
    });
  }

  private extractPairingToken(req: IncomingMessage, url: URL): string | null {
    const headerToken = req.headers['x-colatex-pairing'];
    if (typeof headerToken === 'string' && headerToken.trim()) {
      return headerToken.trim();
    }
    const auth = req.headers.authorization;
    if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    const queryToken = url.searchParams.get('pairing');
    if (queryToken && queryToken.trim()) {
      return queryToken.trim();
    }
    return null;
  }

  private isPaired(req: IncomingMessage, url: URL): boolean {
    if (!this.pairingToken) return true;
    const supplied = this.extractPairingToken(req, url);
    if (!supplied) return false;
    return constantTimeTokenEqual(supplied, this.pairingToken);
  }

  private isOriginPermitted(origin: string | undefined): boolean {
    return isAllowedOrigin(origin, {
      allowedOrigins: this.allowedOrigins,
      allowedHostnames: this.allowedHostnames,
    });
  }

  private applyCorsAndPnaHeaders(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && this.isOriginPermitted(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      res.setHeader('Vary', 'Origin, Access-Control-Request-Private-Network');
    }

    // Always emit Private Network Access (PNA) header on every HTTP response so
    // Chromium/Brave Local Network Access checks pass on all GET/POST/SSE/OPTIONS requests.
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Colatex-Pairing, Range',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Accept-Ranges',
    );
    res.setHeader('Access-Control-Max-Age', '600');
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): void {
    this.touchActivity();
    if (!isLoopbackHostHeader(req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const url = new URL(req.url ?? '/', this.baseUrl);
    if (url.pathname !== '/ws/events' && url.pathname !== '/ws/terminal') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws/terminal' && !this.terminalEnabled) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin && !this.isOriginPermitted(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!this.isPaired(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws/terminal') {
      if (this.activeTerminals.size + this.pendingTerminals >= MAX_CONCURRENT_TERMINALS) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
        socket.destroy();
        return;
      }
      const confinedCwd = resolveConfinedTerminalCwd(
        this.terminalCwd,
        url.searchParams.get('cwd')?.trim(),
      );
      if (!confinedCwd) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.pendingTerminals += 1;
      this.terminalWss.handleUpgrade(req, socket, head, (ws) => {
        this.terminalWss.emit('connection', ws, req);
        void this.attachTerminalSocket(ws, url, confinedCwd);
      });
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
      ws.on('message', () => this.touchActivity());
      ws.on('close', () => this.touchActivity());
      ws.send(this.buildConnectedEventPayload());
    });
  }

  private buildConnectedEventPayload(): string {
    const latest = this.compiler.getLatestCanonicalBuild();
    return JSON.stringify({
      type: 'connected',
      project_id: this.projectId,
      latest_build_id: latest?.buildId ?? null,
      latest_report: latest?.report ?? null,
      auto_compile: this.autoCompileEnabled,
      terminal_enabled: this.terminalEnabled,
      terminal_cwd: this.terminalEnabled ? this.terminalCwd : null,
      timestamp: new Date().toISOString(),
    });
  }

  private broadcastEventPayload(payload: string): void {
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    for (const sseRes of this.sseClients) {
      if (sseRes.writableEnded || sseRes.destroyed) {
        this.sseClients.delete(sseRes);
        continue;
      }
      try {
        sseRes.write(`data: ${payload}\n\n`);
      } catch {
        this.sseClients.delete(sseRes);
      }
    }
  }

  private async attachTerminalSocket(
    ws: WebSocket,
    url: URL,
    confinedCwd: string,
  ): Promise<void> {
    const colsRaw = Number.parseInt(url.searchParams.get('cols') ?? '100', 10);
    const rowsRaw = Number.parseInt(url.searchParams.get('rows') ?? '30', 10);
    const cwd = confinedCwd;

    let session: TerminalSession;
    try {
      session = await spawnTerminalSession({
        cwd,
        cols: Number.isFinite(colsRaw) ? colsRaw : 100,
        rows: Number.isFinite(rowsRaw) ? rowsRaw : 30,
      });
      this.activeTerminals.add(session);
    } catch {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'exit',
            exitCode: 1,
            signal: null,
            error: 'Failed to launch terminal session.',
          }),
        );
        ws.close();
      }
      return;
    } finally {
      this.pendingTerminals = Math.max(0, this.pendingTerminals - 1);
    }

    const cleanup = () => {
      this.activeTerminals.delete(session);
      this.touchActivity();
      try {
        session.kill();
      } catch {
        // ignore
      }
    };

    if (ws.readyState !== WebSocket.OPEN) {
      cleanup();
      return;
    }

    session.onOutput((data) => {
      this.touchActivity();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'output', data }));
      }
    });

    session.onExit(({ exitCode, signal }) => {
      this.activeTerminals.delete(session);
      this.touchActivity();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'exit', exitCode, signal }));
        ws.close();
      }
    });

    ws.on('message', (raw) => {
      this.touchActivity();
      try {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          session.write(msg.data);
        } else if (
          msg.type === 'resize' &&
          typeof msg.cols === 'number' &&
          typeof msg.rows === 'number'
        ) {
          session.resize(msg.cols, msg.rows);
        }
      } catch {
        // Ignore malformed control frames
      }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);

    ws.send(
      JSON.stringify({
        type: 'ready',
        pid: session.pid,
        cwd: session.cwd,
        shell: session.shell,
        pty: session.pty,
      }),
    );
  }

  private broadcastLifecycleEvent(event: BuildLifecycleEvent): void {
    if (this.wss.clients.size === 0 && this.sseClients.size === 0) return;

    const statusPayload = JSON.stringify({
      type: 'build.status',
      status: event.type,
      project_id: event.projectId,
      target: event.target,
      build_id: event.buildId ?? event.report?.build_id ?? null,
      report: event.report ?? null,
      timestamp: event.timestamp,
    });

    const reportPayload = event.report
      ? JSON.stringify({
          type: 'compile.report',
          report: event.report,
          timestamp: event.timestamp,
        })
      : null;

    this.broadcastEventPayload(statusPayload);
    if (reportPayload) {
      this.broadcastEventPayload(reportPayload);
    }
  }

  private runSerializedForProposal<T>(proposalId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.proposalBuildQueues.get(proposalId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.finally(() => {
      if (this.proposalBuildQueues.get(proposalId) === tail) {
        this.proposalBuildQueues.delete(proposalId);
      }
    });
    tail.catch(() => undefined);
    this.proposalBuildQueues.set(proposalId, tail);
    return next;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.touchActivity();
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, {
        error: {
          code: 'invalid_host',
          message: 'Non-loopback Host header rejected (DNS rebinding protection).',
        },
      });
      return;
    }

    this.applyCorsAndPnaHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Block cross-origin HTTP CSRF (e.g. text/plain no-cors POSTs) from any untrusted Origin
    const originHeader = req.headers.origin;
    if (originHeader && !this.isOriginPermitted(originHeader)) {
      sendJson(res, 403, {
        error: {
          code: 'origin_not_allowed',
          message: 'Origin is not permitted by this CoLaTeX Companion Daemon.',
        },
      });
      return;
    }

    const url = new URL(req.url ?? '/', this.baseUrl);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // 1. GET /health
      if (method === 'GET' && pathname === '/health') {
        const latest = this.compiler.getLatestCanonicalBuild();
        const paired = this.isPaired(req, url);
        const health: DaemonHealthResponse = {
          status: 'ok',
          version: this.version,
          host: this.host,
          port: this.boundPort,
          project_id: this.projectId,
          root_tex: this.compiler.rootTex,
          engine: this.compiler.engine,
          available_engines: this.environment?.availableEngines ?? [],
          can_compile: this.environment?.canCompile ?? false,
          latest_build_id: latest?.buildId ?? null,
          latest_report: paired ? (latest?.report ?? null) : null,
          pairing_required: Boolean(this.pairingToken),
          paired,
          local_only: this.localOnly,
          auto_compile: this.autoCompileEnabled,
          terminal_enabled: this.terminalEnabled,
          terminal_cwd: this.terminalEnabled && paired ? this.terminalCwd : null,
        };
        sendJson(res, 200, health);
        return;
      }

      // Enforce pairing token on all other endpoints when configured
      if (!this.isPaired(req, url)) {
        sendJson(res, 401, {
          error: {
            code: 'invalid_pairing_token',
            message: 'Missing or invalid X-Colatex-Pairing token.',
          },
        });
        return;
      }

      // 1a. GET /events/sse (HTTP Server-Sent Events fallback for https:// -> loopback when ws:// is blocked)
      if (method === 'GET' && pathname === '/events/sse') {
        if (this.sseClients.size >= MAX_CONCURRENT_SSE_CLIENTS) {
          sendJson(res, 429, {
            error: {
              code: 'too_many_sse_clients',
              message: `Maximum concurrent SSE connections (${MAX_CONCURRENT_SSE_CLIENTS}) reached.`,
            },
          });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        this.sseClients.add(res);
        res.write(`data: ${this.buildConnectedEventPayload()}\n\n`);

        const cleanup = () => {
          this.sseClients.delete(res);
          this.touchActivity();
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
        return;
      }

      // 1b. POST /config (live toggleable daemon config, e.g. auto_compile)
      if (method === 'POST' && pathname === '/config') {
        const body = await readJsonBody(req);
        if (body.auto_compile !== undefined) {
          if (typeof body.auto_compile !== 'boolean') {
            sendJson(res, 400, {
              error: {
                code: 'invalid_config',
                message: 'Field "auto_compile" must be a boolean.',
              },
            });
            return;
          }
          this.setAutoCompile(body.auto_compile);
          const payload = JSON.stringify({
            type: 'config.updated',
            project_id: this.projectId,
            auto_compile: this.autoCompileEnabled,
            timestamp: new Date().toISOString(),
          });
          this.broadcastEventPayload(payload);
        }
        sendJson(res, 200, {
          project_id: this.projectId,
          auto_compile: this.autoCompileEnabled,
        });
        return;
      }

      // 2. POST /builds/trigger (and POST /build alias)
      if (method === 'POST' && (pathname === '/builds/trigger' || pathname === '/build')) {
        const body = await readJsonBody(req);
        const rawRootTex = typeof body.root_tex === 'string' ? body.root_tex : undefined;
        let rootTex: string | undefined;
        if (rawRootTex !== undefined) {
          try {
            rootTex = validateRootTexPath(this.compiler.workDir, rawRootTex);
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_root_tex',
                message: err instanceof Error ? err.message : 'Invalid root_tex path.',
              },
            });
            return;
          }
        }
        const revisionOid = typeof body.revision_oid === 'string' ? body.revision_oid : undefined;
        const force = body.force === true;
        const fastDraft = body.fast_draft === true;
        if (this.beforeCanonicalBuild) {
          await this.beforeCanonicalBuild();
        }
        if (url.searchParams.get('async') === 'true') {
          void this.compiler.triggerCanonicalBuild({ rootTex, revisionOid, force, fastDraft });
          sendJson(res, 202, { status: 'building', project_id: this.projectId });
          return;
        }
        const { cached, ...report } = await this.compiler.triggerCanonicalBuild({
          rootTex,
          revisionOid,
          force,
          fastDraft,
        });
        sendJson(res, 200, {
          ...report,
          report,
          cached,
        });
        return;
      }

      // 3. POST /builds/proposal/:proposalId
      const proposalBuildMatch = /^\/builds\/proposal\/([^/]+)$/.exec(pathname);
      if (method === 'POST' && proposalBuildMatch) {
        const proposalId = safeDecodeUriComponent(proposalBuildMatch[1], 'proposalId');
        if (!SAFE_ENTITY_ID_RE.test(proposalId)) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_proposal_id',
              message: `Invalid proposal ID "${proposalId}".`,
            },
          });
          return;
        }
        if (!this.materializeProposal) {
          sendJson(res, 501, {
            error: {
              code: 'proposal_materializer_unavailable',
              message: 'Proposal preview materialization is not configured on this daemon.',
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        const inlineFiles = validateInlineProposalFiles(body.files, this.compiler.workDir);
        const rawRootTex = typeof body.root_tex === 'string' ? body.root_tex : undefined;
        let rootTex: string | undefined;
        if (rawRootTex !== undefined) {
          try {
            rootTex = validateRootTexPath(this.compiler.workDir, rawRootTex);
          } catch (err) {
            sendJson(res, 400, {
              error: {
                code: 'invalid_root_tex',
                message: err instanceof Error ? err.message : 'Invalid root_tex path.',
              },
            });
            return;
          }
        }
        const force = body.force === true;
        const fastDraft = body.fast_draft === true;

        const { cached, ...report } = await this.runSerializedForProposal(proposalId, async () => {
          const { previewWorkDir, previewOutDir } = await this.materializeProposal!(
            proposalId,
            inlineFiles,
          );
          return this.compiler.compileProposalPreview({
            proposalId,
            previewWorkDir,
            previewOutDir,
            rootTex,
            force,
            fastDraft,
          });
        });
        sendJson(res, 200, {
          ...report,
          report,
          cached,
        });
        return;
      }

      // 4. GET /builds/proposal/:proposalId/output.pdf
      const proposalPdfMatch = /^\/builds\/proposal\/([^/]+)\/output\.pdf$/.exec(pathname);
      if (method === 'GET' && proposalPdfMatch) {
        const proposalId = safeDecodeUriComponent(proposalPdfMatch[1], 'proposalId');
        if (!SAFE_ENTITY_ID_RE.test(proposalId)) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_proposal_id',
              message: `Invalid proposal ID "${proposalId}".`,
            },
          });
          return;
        }
        const record = this.compiler.getProposalBuild(proposalId);
        if (!record?.pdfPath) {
          sendJson(res, 404, {
            error: {
              code: 'pdf_not_found',
              message: `No compiled PDF found for proposal "${proposalId}".`,
            },
          });
          return;
        }
        await this.streamPdf(res, record.pdfPath);
        return;
      }

      // 5. GET /builds/:buildId/output.pdf
      const buildPdfMatch = /^\/builds\/([^/]+)\/output\.pdf$/.exec(pathname);
      if (method === 'GET' && buildPdfMatch) {
        const buildId = safeDecodeUriComponent(buildPdfMatch[1], 'buildId');
        const record = this.compiler.getBuild(buildId);
        if (!record?.pdfPath) {
          sendJson(res, 404, {
            error: {
              code: 'pdf_not_found',
              message: `No compiled PDF found for build "${buildId}".`,
            },
          });
          return;
        }
        await this.streamPdf(res, record.pdfPath);
        return;
      }

      // 6. GET /builds/:buildId/synctex/forward?file=...&line=...&col=...
      const synctexForwardMatch = /^\/builds\/([^/]+)\/synctex\/forward$/.exec(pathname);
      if (method === 'GET' && synctexForwardMatch) {
        const buildId = safeDecodeUriComponent(synctexForwardMatch[1], 'buildId');
        const synctex = this.compiler.getSyncTeX(buildId);
        if (!synctex) {
          sendJson(res, 404, {
            error: {
              code: 'synctex_not_found',
              message: `No SyncTeX index available for build "${buildId}".`,
            },
          });
          return;
        }
        const file = url.searchParams.get('file') ?? '';
        const line = Number.parseInt(url.searchParams.get('line') ?? '', 10);
        const colRaw = url.searchParams.get('col');
        const col = colRaw ? Number.parseInt(colRaw, 10) : undefined;

        if (!file || !Number.isFinite(line) || line < 1) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_synctex_query',
              message: 'Query parameters "file" and positive integer "line" are required.',
            },
          });
          return;
        }

        const result = synctex.forward(file, line, col);
        if (!result) {
          sendJson(res, 404, {
            error: {
              code: 'synctex_no_match',
              message: `No SyncTeX target found for ${file}:${line}.`,
            },
          });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      // 7. GET /builds/:buildId/synctex/inverse?page=...&x=...&y=...
      const synctexInverseMatch = /^\/builds\/([^/]+)\/synctex\/inverse$/.exec(pathname);
      if (method === 'GET' && synctexInverseMatch) {
        const buildId = safeDecodeUriComponent(synctexInverseMatch[1], 'buildId');
        const synctex = this.compiler.getSyncTeX(buildId);
        if (!synctex) {
          sendJson(res, 404, {
            error: {
              code: 'synctex_not_found',
              message: `No SyncTeX index available for build "${buildId}".`,
            },
          });
          return;
        }
        const page = Number.parseInt(url.searchParams.get('page') ?? '', 10);
        const x = Number.parseFloat(url.searchParams.get('x') ?? '');
        const y = Number.parseFloat(url.searchParams.get('y') ?? '');

        if (!Number.isFinite(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y)) {
          sendJson(res, 400, {
            error: {
              code: 'invalid_synctex_query',
              message: 'Query parameters "page" (>=1), "x", and "y" are required.',
            },
          });
          return;
        }

        const result = synctex.inverse(page, x, y);
        if (!result) {
          sendJson(res, 404, {
            error: {
              code: 'synctex_no_match',
              message: `No SyncTeX source location found at page ${page} (${x}, ${y}).`,
            },
          });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      sendJson(res, 404, {
        error: {
          code: 'not_found',
          message: `Route ${method} ${pathname} not found.`,
        },
      });
    } catch (err) {
      if (err instanceof HttpRequestValidationError) {
        sendJson(res, err.statusCode, {
          error: {
            code: err.code,
            message: err.message,
          },
        });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: 'daemon_internal_error',
          message: 'Internal daemon error.',
        },
      });
    }
  }

  private async streamPdf(res: ServerResponse, pdfPath: string): Promise<void> {
    try {
      const pdfBytes = await fs.readFile(pdfPath);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdfBytes.length,
        'Accept-Ranges': 'none',
        'Cache-Control': 'no-store',
      });
      res.end(pdfBytes);
    } catch {
      sendJson(res, 404, {
        error: {
          code: 'pdf_read_error',
          message: 'Compiled PDF file could not be read from disk.',
        },
      });
    }
  }
}
