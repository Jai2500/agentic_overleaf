import readline from 'node:readline';
import { MCP_ENDPOINT_PATH } from '@colatex/shared';
import type { FetchLike } from '../daemon/sync.js';

export interface McpStdioBridgeOptions {
  hubUrl: string;
  projectId: string;
  token?: string;
  protocolVersion?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  fetchImpl?: FetchLike;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

/**
 * Parse a Streamable HTTP SSE stream (`text/event-stream`) and invoke `onData` for each
 * complete SSE event payload (`data:` lines joined by `\n`).
 */
export async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onData: (data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n').trim();
      dataLines = [];
      if (payload) {
        onData(payload);
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith('\r')) {
          line = line.slice(0, -1);
        }

        if (line === '') {
          flushEvent();
        } else if (line.startsWith('data:')) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const raw of buffer.split(/\r?\n/)) {
        if (raw === '') {
          flushEvent();
        } else if (raw.startsWith('data:')) {
          const val = raw.slice(5);
          dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
        }
      }
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Bidirectional line-delimited JSON-RPC stdio <-> Streamable HTTP `/mcp?project=:projectId` proxy.
 * Maintains `Mcp-Session-Id` across requests and handles both `application/json` and
 * `text/event-stream` (SSE) responses cleanly.
 */
export class McpStdioBridge {
  readonly endpointUrl: string;
  readonly token?: string;
  readonly protocolVersion: string;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly errorOutput?: NodeJS.WritableStream;
  private readonly fetchImpl: FetchLike;

  private sessionId: string | null = null;
  private rl: readline.Interface | null = null;
  private inFlight = new Set<Promise<void>>();
  private closed = false;

  constructor(options: McpStdioBridgeOptions) {
    const base = options.hubUrl.replace(/\/+$/, '');
    const url = new URL(`${base}${MCP_ENDPOINT_PATH}`);
    url.searchParams.set('project', options.projectId);
    this.endpointUrl = url.toString();
    this.token = options.token;
    this.protocolVersion = options.protocolVersion ?? '2025-03-26';
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  private writeLine(payload: unknown): void {
    const line = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.output.write(`${line}\n`);
  }

  private writeLog(message: string): void {
    this.errorOutput?.write(`[colatex mcp-stdio] ${message}\n`);
  }

  /**
   * Forward a single parsed JSON-RPC message over Streamable HTTP `/mcp`.
   */
  async forwardRawLine(rawLine: string): Promise<void> {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: JsonRpcMessage;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcMessage;
    } catch (err) {
      this.writeLine({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: `Invalid JSON-RPC input: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': this.protocolVersion,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    try {
      const response = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers,
        body: trimmed,
      });

      const returnedSessionId =
        response.headers.get('mcp-session-id') ?? response.headers.get('Mcp-Session-Id');
      if (returnedSessionId && returnedSessionId.trim()) {
        this.sessionId = returnedSessionId.trim();
      }

      // Notifications commonly receive 202 Accepted or 204 No Content with empty body
      if (response.status === 202 || response.status === 204) {
        return;
      }

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        // Try passing through server-formatted JSON-RPC error if valid
        if (errBody.trim().startsWith('{')) {
          try {
            const errJson = JSON.parse(errBody) as Record<string, unknown>;
            if (errJson.jsonrpc === '2.0') {
              this.writeLine(errJson);
              return;
            }
          } catch {
            // fall through to synthesized JSON-RPC error
          }
        }
        if (parsed.id !== undefined) {
          this.writeLine({
            jsonrpc: '2.0',
            id: parsed.id,
            error: {
              code: -32000,
              message: `MCP HTTP error ${response.status}: ${errBody || response.statusText}`,
            },
          });
        } else {
          this.writeLog(`HTTP ${response.status} on notification: ${errBody}`);
        }
        return;
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();

      if (contentType.includes('text/event-stream') && response.body) {
        await consumeSseStream(response.body, (data) => {
          const cleaned = data.trim();
          if (!cleaned || cleaned === '[DONE]') return;
          try {
            const msg = JSON.parse(cleaned) as unknown;
            this.writeLine(msg);
          } catch {
            this.writeLog(`Ignoring non-JSON SSE event: ${cleaned.slice(0, 120)}`);
          }
        });
        return;
      }

      const text = (await response.text()).trim();
      if (!text) return;

      const json = JSON.parse(text) as unknown;
      if (Array.isArray(json)) {
        for (const item of json) {
          this.writeLine(item);
        }
      } else {
        this.writeLine(json);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (parsed.id !== undefined) {
        this.writeLine({
          jsonrpc: '2.0',
          id: parsed.id,
          error: {
            code: -32000,
            message: `MCP transport error: ${message}`,
          },
        });
      } else {
        this.writeLog(`Transport error on notification: ${message}`);
      }
    }
  }

  /**
   * Start reading newline-delimited JSON-RPC messages from `input` until EOF or `close()`.
   */
  start(): Promise<void> {
    if (this.rl) {
      throw new Error('McpStdioBridge already started');
    }

    return new Promise<void>((resolve) => {
      const rl = readline.createInterface({
        input: this.input,
        crlfDelay: Infinity,
      });
      this.rl = rl;

      rl.on('line', (line) => {
        if (this.closed) return;
        const p = this.forwardRawLine(line).finally(() => {
          this.inFlight.delete(p);
        });
        this.inFlight.add(p);
      });

      rl.on('close', () => {
        void Promise.allSettled(Array.from(this.inFlight)).then(() => {
          void this.terminateSession().finally(() => resolve());
        });
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.rl?.close();
    this.rl = null;
    await Promise.allSettled(Array.from(this.inFlight));
    await this.terminateSession();
  }

  private async terminateSession(): Promise<void> {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = null;
    const headers: Record<string, string> = {
      'Mcp-Session-Id': sid,
      'MCP-Protocol-Version': this.protocolVersion,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    try {
      await this.fetchImpl(this.endpointUrl, { method: 'DELETE', headers });
    } catch {
      // Best-effort session teardown
    }
  }
}
